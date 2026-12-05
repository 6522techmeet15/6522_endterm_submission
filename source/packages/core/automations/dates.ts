/**
 * Dates and periods for the MetaMask automations. The model writes a date as "2026-12-01" or "2026-12-01T09:30"
 * (the user's local time), or copies the user's own words for a day from now from a short list with only one
 * reading ("tomorrow 9am", "in 2 weeks"); the app turns either into an exact time here, from this computer's
 * clock, and every card shows the exact date and time it will ask MetaMask for. Small models get the day after
 * "tomorrow" wrong even with today's date in front of them (#554): adding days is arithmetic, which code does.
 *
 * The model is never trusted with "today": a date-only start of today means now, and any earlier
 * time is refused, so a wrong guess cannot backdate a permission.
 */
import { AccessLayerError } from "../../shared/errors/errors.js";

const DAY = 86_400;

/**
 * How often a recurring payment or spend limit refills: "day", "week", or a whole number of days or weeks
 * ("3 days", "2 weeks"); also "daily", "weekly", and "month", "monthly" or a number of months up to 12. A
 * MetaMask period has a fixed length in seconds, so a calendar month is not one: a month is read as 30 days,
 * the card shows "30 days", and the user is told. qwen3:1.7b wrote "month" for "every month", which was refused.
 */
export const EVERY_ALTERNATIVES = "day|week|daily|weekly|month|monthly|[1-9][0-9]{0,2} (?:day|week)s?|(?:[1-9]|1[0-2]) months?";
export const EVERY_PATTERN = `^(?:${EVERY_ALTERNATIVES})$`;
const EVERY = new RegExp(EVERY_PATTERN);
const DAYS_PER_UNIT: Readonly<Record<string, number>> = { day: 1, daily: 1, week: 7, weekly: 7, month: 30, monthly: 30 };

/** The length of a period ("3 days", "monthly") in seconds, or undefined when it is not one. */
export function everySeconds(text: unknown): number | undefined {
  if (typeof text !== "string" || !EVERY.test(text)) return undefined;
  const [count, unit] = text.includes(" ") ? [Number(text.split(" ")[0]), text.split(" ")[1] as string] : [1, text];
  return count * (DAYS_PER_UNIT[unit.replace(/s$/, "")] as number) * DAY;
}

/** A length in seconds as a period ("day", "3 days", "2 weeks"), or undefined when it is not whole days. */
export function everyText(seconds: number): string | undefined {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds % DAY !== 0) return undefined;
  const days = seconds / DAY;
  const text = days === 1 ? "day" : days === 7 ? "week" : days % 7 === 0 ? `${days / 7} weeks` : `${days} days`;
  return everySeconds(text) === undefined ? undefined : text;
}

/** A time of day as people write it: "21:00", "9:30", "9am", "9 am", "9:30pm". */
const TIME_WORDS = "(?:[01]?[0-9]|2[0-3]):[0-5][0-9]|(?:1[0-2]|0?[1-9])(?::[0-5][0-9])? ?(?:am|pm)";
/** A day from now in words that have only one reading. Weekday names are left out: "next Friday" has two. */
const DAY_WORDS = "today|tomorrow|(?:the )?day after tomorrow|in [1-9][0-9]{0,2} (?:day|week)s?";
/** What a date argument may be, for the tool specs: a date (seconds are dropped), or day words with a time. */
export const DATE_ALTERNATIVES = `[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}(?::[0-9]{2})?)?|(?:${DAY_WORDS})(?:,? (?:at )?(?:${TIME_WORDS}))?`;
export const DATE_PATTERN = `^(?:${DATE_ALTERNATIVES})$`;
/** Long enough for "the day after tomorrow at 11:30 pm". */
export const DATE_MAX_LENGTH = 40;

const DATE_TEXT = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::[0-9]{2})?)?$/;
const WORDS_TEXT = new RegExp(`^(${DAY_WORDS})(?:,? (?:at )?(${TIME_WORDS}))?$`);

/** A time the user wrote ("9:30pm", "21:00") as HH:MM. */
function clockTime(text: string): string {
  const [, h, m, half] = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)?$/.exec(text) as RegExpExecArray;
  let hour = Number(h);
  if (half === "am" && hour === 12) hour = 0;
  else if (half === "pm" && hour < 12) hour += 12;
  return `${pad2(hour)}:${m ?? "00"}`;
}

/**
 * The date for the user's own words for a day from now, as a date argument ("tomorrow 9am" -> "2026-12-04T09:00"),
 * from `nowMs` in this computer's time zone; null when the text is not such words. Case and spacing do not matter.
 */
export function dateFromWords(text: string, nowMs: number): string | null {
  const m = WORDS_TEXT.exec(text.trim().toLowerCase().replace(/\s+/g, " "));
  if (!m) return null;
  const day = m[1] as string;
  const days =
    day === "today" ? 0
    : day === "tomorrow" ? 1
    : day.endsWith("day after tomorrow") ? 2
    : Number(day.split(" ")[1]) * (day.includes("week") ? 7 : 1);
  const now = new Date(nowMs);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return m[2] === undefined ? date : `${date}T${clockTime(m[2])}`;
}

/** Day words anywhere in a message ("pay ben tomorrow at 9am"): the day (group 1), with the time if any. */
const WORDS_IN_TEXT = new RegExp(`\\b(${DAY_WORDS})(?:,? (?:at )?(?:${TIME_WORDS}))?(?![\\w:])`, "g");

/**
 * When the user's message has day words from the list ("tomorrow at 9am") and a date argument falls on another day,
 * what to tell the model; null when they agree, or the message has no such words or two different ones. qwen3:1.7b
 * wrote "today 9am" for "tomorrow at 9am" (#554): copying is not reliable either, so code compares the day, as the
 * intent layer compares amounts with the user's words. Only the day is named back, never the user's time: with a
 * hosted model the time is hidden from it (span_reader/redaction.py).
 */
export function dayDiffersFromWords(date: string, userText: string, nowMs: number): string | null {
  const days = new Set([...userText.toLowerCase().replace(/\s+/g, " ").matchAll(WORDS_IN_TEXT)].map((m) => (m[1] as string).replace(/^the /, "")));
  if (days.size !== 1) return null;
  const said = [...days][0] as string;
  const given = DATE_TEXT.exec(dateFromWords(date.trim(), nowMs) ?? date.trim());
  if (!given) return null; // another form: parseUserDate refuses it
  if (`${given[1]}-${given[2]}-${given[3]}` === (dateFromWords(said, nowMs) as string)) return null;
  return `The date is not the day the user gave ("${said}"), so nothing was prepared. Give the date as the user's own words: "${said}" with the time they gave, if any.`;
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * A month named alone ("March", "until march"): it has two readings, its first day or its last, so the user is asked;
 * the model is given both dates in the next such month, with the year, which it got wrong (#554: "until March" was
 * written as 2026-03-31 on 3 December 2026). Undefined for anything else.
 */
function monthReadings(text: string, nowMs: number): string | undefined {
  const word = text.toLowerCase().replace(/^(?:until|till|til|through|to|by|end of|in)\s+/, "").trim();
  const index = MONTH_NAMES.findIndex((n) => n === word || (word.length >= 3 && n.startsWith(word) && word === n.slice(0, 3)));
  if (index < 0) return undefined;
  const now = new Date(nowMs);
  const year = now.getFullYear() + (index < now.getMonth() ? 1 : 0);
  const last = new Date(year, index + 1, 0).getDate();
  const day = (d: number) => `${year}-${pad2(index + 1)}-${pad2(d)}`;
  return `"${text}" can mean ${day(1)} or ${day(last)}, so nothing was prepared. Ask the user which date they mean, then give it in full.`;
}

/** Whether a date argument is in a form parseUserDate reads (whether it is in the past is checked there). */
export function isUserDate(text: string): boolean {
  return DATE_TEXT.test(text.trim()) || WORDS_TEXT.test(text.trim().toLowerCase().replace(/\s+/g, " "));
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Now, rounded up to the next whole minute, in unix seconds: the start when the user gave none. */
export function startNow(nowMs: number): number {
  return Math.ceil(nowMs / 60_000) * 60;
}

/**
 * Unix seconds for a date the user gave: "YYYY-MM-DD" is local midnight, "YYYY-MM-DDTHH:MM" the local
 * time (seconds, if written, are dropped), and day words ("tomorrow 9am", dateFromWords) the same from
 * this computer's clock. A date of today (without a time), or a time within the current minute, means now
 * (rounded up to the next minute). Throws AccessLayerError INVALID_ARGUMENTS for anything else in the past,
 * a date that does not exist (2026-02-30) or text in another form.
 */
export function parseUserDate(text: string, nowMs: number): number {
  const shown = typeof text === "string" ? text.trim().slice(0, DATE_MAX_LENGTH) : "";
  const m = DATE_TEXT.exec(dateFromWords(shown, nowMs) ?? shown);
  const monthOnly = m ? undefined : monthReadings(shown, nowMs);
  if (monthOnly) throw new AccessLayerError("USER_CHOICE_NEEDED", monthOnly);
  if (!m) {
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      `The date is not one the app can read, so nothing was prepared. Give the date as YYYY-MM-DD or YYYY-MM-DDTHH:MM in your local time, or as today, tomorrow, the day after tomorrow, in N days or in N weeks with an optional time such as 7pm, then ask again.`,
    );
  }
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4] ?? "00", m[5] ?? "00"].map(Number) as [number, number, number, number, number];
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  // Date rolls impossible values over (30 Feb -> 2 Mar); a real date reads back unchanged.
  // A local time skipped by a daylight-saving change also reads back differently.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      `${shown} is not a real date and time in your time zone, so nothing was prepared. Check the day, month and time, then ask again.`,
    );
  }
  const seconds = Math.floor(date.getTime() / 1000);
  const now = startNow(nowMs);
  if (seconds >= now) return seconds;
  const today = new Date(nowMs);
  const isToday = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  // "Today" without a time, or a time in the current minute, means now.
  if ((m[4] === undefined && isToday) || seconds >= Math.floor(nowMs / 60_000) * 60) return now;
  throw new AccessLayerError(
    "INVALID_ARGUMENTS",
    // Today's date with it: a small model wrote 2026-03-31 for "until March" on 3 December 2026 (#554).
    `${shown} is in the past (it is now ${formatExactDate(Math.floor(nowMs / 1000))}), so nothing was prepared. Give a date and time from now on, then ask again.`,
  );
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The exact local date and time for a card, e.g. "Tue 1 Dec 2026, 00:00 (your local time)". */
export function formatExactDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())} (your local time)`;
}

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;

/**
 * A length of time in words: "1 week", "2 weeks", "30 days", "1 day 6 hours", "45 minutes".
 * Whole weeks are named only when the length is an exact number of weeks.
 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 seconds";
  const s = Math.floor(seconds);
  if (s % (7 * DAY) === 0) return plural(s / (7 * DAY), "week");
  const parts: string[] = [];
  const days = Math.floor(s / DAY);
  const hours = Math.floor((s % DAY) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  if (days) parts.push(plural(days, "day"));
  if (hours) parts.push(plural(hours, "hour"));
  if (minutes) parts.push(plural(minutes, "minute"));
  if (rest) parts.push(plural(rest, "second"));
  return parts.join(" ");
}
