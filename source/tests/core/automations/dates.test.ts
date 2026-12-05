import { describe, expect, it } from "vitest";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { dateFromWords, dayDiffersFromWords, everySeconds, everyText, formatDuration, formatExactDate, isUserDate, parseUserDate } from "../../../packages/core/automations/dates.js";

/** Local time, like the user's own clock. */
const local = (y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): number => new Date(y, m - 1, d, hh, mm, ss).getTime();
const seconds = (ms: number): number => Math.floor(ms / 1000);

const NOW = local(2026, 11, 22, 14, 5, 30);

function refusal(fn: () => unknown): AccessLayerError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AccessLayerError);
    return err as AccessLayerError;
  }
  throw new Error("expected a refusal");
}

describe("parseUserDate", () => {
  it("reads a date as local midnight and a date with a time as that local time", () => {
    expect(parseUserDate("2026-12-01", NOW)).toBe(seconds(local(2026, 12, 1)));
    expect(parseUserDate("2026-12-01T09:30", NOW)).toBe(seconds(local(2026, 12, 1, 9, 30)));
    expect(parseUserDate(" 2027-02-28T23:59 ", NOW)).toBe(seconds(local(2027, 2, 28, 23, 59)));
  });

  it("takes today (without a time) as now, rounded up to the next minute", () => {
    expect(parseUserDate("2026-11-22", NOW)).toBe(seconds(local(2026, 11, 22, 14, 6)));
    // A time in the current minute is now too.
    expect(parseUserDate("2026-11-22T14:05", NOW)).toBe(seconds(local(2026, 11, 22, 14, 6)));
    // On the minute exactly, now is not moved.
    expect(parseUserDate("2026-11-22", local(2026, 11, 22, 8, 0, 0))).toBe(seconds(local(2026, 11, 22, 8, 0)));
  });

  it("refuses dates and times in the past and says how to fix it", () => {
    for (const past of ["2026-11-21", "2026-11-22T14:04", "2025-12-01T10:00"]) {
      const err = refusal(() => parseUserDate(past, NOW));
      expect(err.code).toBe("INVALID_ARGUMENTS");
      expect(err.message).toContain("is in the past");
      expect(err.message).toContain("from now on");
    }
  });

  it("refuses dates that do not exist", () => {
    for (const bad of ["2026-02-30", "2027-02-29", "2026-13-01", "2026-12-32", "2026-12-01T24:00", "2026-12-01T10:60"]) {
      const err = refusal(() => parseUserDate(bad, NOW));
      expect(err.code).toBe("INVALID_ARGUMENTS");
      expect(err.message).toContain("not a real date");
    }
    // 2028 is a leap year.
    expect(parseUserDate("2028-02-29", NOW)).toBe(seconds(local(2028, 2, 29)));
  });

  it("refuses other forms and tells the user the form to use", () => {
    // Seconds ("2026-12-01T10:00:00") are read, and dropped: see "drops seconds" below (#554).
    for (const bad of ["next friday", "1/12/2026", "2026-12-1", "2026-12-01 10:00", "2026-12-01T10:00Z", ""]) {
      const err = refusal(() => parseUserDate(bad, NOW));
      expect(err.code).toBe("INVALID_ARGUMENTS");
      expect(err.message).toContain("YYYY-MM-DD or YYYY-MM-DDTHH:MM");
      // The text goes back to the model: it never repeats what was written there (#317).
      if (bad) expect(err.message).not.toContain(bad);
    }
  });
});

// #554: small models write today's date for "tomorrow". The user's words for a day from now, from a list with only one
// reading, are worked out here from this computer's clock; the card shows the exact date.
describe("a day from now in the user's words", () => {
  it("works the date out from now, with the time the user gave", () => {
    // NOW is Sunday 22 November 2026, 14:05.
    const cases: [string, string][] = [
      ["tomorrow", "2026-11-23"],
      ["Tomorrow 9am", "2026-11-23T09:00"],
      ["tomorrow at 9:30 PM", "2026-11-23T21:30"],
      ["tomorrow, 12am", "2026-11-23T00:00"],
      ["tomorrow 12pm", "2026-11-23T12:00"],
      ["day after tomorrow 21:00", "2026-11-24T21:00"],
      ["the day after tomorrow", "2026-11-24"],
      ["in 3 days", "2026-11-25"],
      ["in 10 days", "2026-12-02"],
      ["in 1 week", "2026-11-29"],
      ["in 2 weeks 7 am", "2026-12-06T07:00"],
      ["today 18:30", "2026-11-22T18:30"],
    ];
    for (const [words, date] of cases) {
      expect(dateFromWords(words, NOW), words).toBe(date);
      expect(isUserDate(words), words).toBe(true);
    }
  });

  it("reads nothing with two readings or another form: those stay the model's to write in full, or to ask", () => {
    for (const words of ["friday", "next friday", "on friday", "tomorrow morning", "in 0 days", "tomorrow 25:00", "tomorrow 13pm", "next week", "2026-12-01", "tmrw"]) {
      expect(dateFromWords(words, NOW), words).toBeNull();
    }
    for (const words of ["friday", "next week", "tomorrow morning", "1 Dec"]) expect(isUserDate(words), words).toBe(false);
  });

  it("turns the words into the exact time, and still refuses the past", () => {
    expect(parseUserDate("tomorrow 9am", NOW)).toBe(seconds(local(2026, 11, 23, 9, 0)));
    expect(parseUserDate("in 2 weeks", NOW)).toBe(seconds(local(2026, 12, 6)));
    expect(parseUserDate("today", NOW)).toBe(seconds(local(2026, 11, 22, 14, 6))); // today without a time: now
    expect(refusal(() => parseUserDate("today 9am", NOW)).message).toMatch(/in the past/);
    expect(refusal(() => parseUserDate("next friday", NOW)).message).toMatch(/tomorrow, the day after tomorrow, in N days/);
  });

  it("drops seconds from a full date and time", () => {
    expect(parseUserDate("2026-12-01T09:30:45", NOW)).toBe(seconds(local(2026, 12, 1, 9, 30)));
    expect(isUserDate("2026-12-01T09:30:00")).toBe(true);
  });
});

describe("formatExactDate", () => {
  it("names the weekday, day, month, year and 24-hour local time", () => {
    expect(formatExactDate(seconds(local(2026, 12, 1)))).toBe("Tue 1 Dec 2026, 00:00 (your local time)");
    expect(formatExactDate(seconds(local(2027, 3, 14, 21, 7)))).toBe("Sun 14 Mar 2027, 21:07 (your local time)");
  });
});

describe("formatDuration and periods", () => {
  it("takes any whole number of days or weeks as a period, and a month as 30 days, and nothing else", () => {
    expect(["day", "week", "3 days", "2 weeks", "30 days", "90 days", "1 day", "45 days", "6 weeks"].map(everySeconds)).toEqual(
      [1, 7, 3, 14, 30, 90, 1, 45, 42].map((d) => d * 86_400),
    );
    // #554: a small model wrote "month" for "every month", which was refused. A MetaMask period has a fixed length,
    // so a month is read as 30 days; the card shows "30 days" and the skill tells the user.
    expect(["daily", "weekly", "month", "monthly", "1 month", "3 months", "12 months"].map(everySeconds)).toEqual(
      [1, 7, 30, 30, 30, 90, 360].map((d) => d * 86_400),
    );
    for (const bad of ["", "0 days", "0 months", "13 months", "2.5 days", "days", "3  days", "1000 days", " week", "yearly", 7]) expect(everySeconds(bad), String(bad)).toBeUndefined();
  });

  it("writes a length in seconds as a period, back and forth", () => {
    expect([1, 7, 3, 14, 30, 90].map((d) => everyText(d * 86_400))).toEqual(["day", "week", "3 days", "2 weeks", "30 days", "90 days"]);
    expect(everyText(86_400 + 3600)).toBeUndefined();
    for (const t of ["day", "week", "3 days", "2 weeks", "45 days"]) expect(everyText(everySeconds(t) as number)).toBe(t);
  });

  it("writes lengths in words", () => {
    expect(formatDuration(86_400)).toBe("1 day");
    expect(formatDuration(604_800)).toBe("1 week");
    expect(formatDuration(1_209_600)).toBe("2 weeks");
    expect(formatDuration(2_592_000)).toBe("30 days");
    expect(formatDuration(7_776_000)).toBe("90 days");
    expect(formatDuration(86_400 + 6 * 3600)).toBe("1 day 6 hours");
    expect(formatDuration(45 * 60)).toBe("45 minutes");
    expect(formatDuration(3661)).toBe("1 hour 1 minute 1 second");
    expect(formatDuration(0)).toBe("0 seconds");
  });
});

describe("a date checked against the user's day words (#554)", () => {
  // qwen3:1.7b wrote "today 9am" for "tomorrow at 9am": the page names the user's day back, so the model corrects it.
  const asked = "send 0.001 ETH to Ben tomorrow at 9am";
  const tomorrow = dateFromWords("tomorrow", NOW) as string;

  it("lets a date on the day the user gave through, in words or in full", () => {
    for (const date of ["tomorrow 9am", "tomorrow at 9am", `${tomorrow}T09:00`, tomorrow]) expect(dayDiffersFromWords(date, asked, NOW), date).toBeNull();
    expect(dayDiffersFromWords(dateFromWords("in 2 days", NOW) as string, "pay ben the day after tomorrow", NOW)).toBeNull();
  });

  it("names the user's day, never their time, when the date is another day", () => {
    const today = dateFromWords("today", NOW) as string;
    for (const date of ["today 9am", `${today}T09:00`, "in 2 days"]) {
      expect(dayDiffersFromWords(date, asked, NOW), date).toBe('The date is not the day the user gave ("tomorrow"), so nothing was prepared. Give the date as the user\'s own words: "tomorrow" with the time they gave, if any.');
    }
  });

  it("checks nothing when the message has no such words, or two different ones", () => {
    expect(dayDiffersFromWords("2026-12-25", "pay ben next friday", NOW)).toBeNull();
    expect(dayDiffersFromWords("today 9am", "pay ben today, not tomorrow", NOW)).toBeNull();
    expect(dayDiffersFromWords("not a date", asked, NOW)).toBeNull(); // parseUserDate refuses it
  });
});

describe("a month named alone (#554)", () => {
  it("is asked about, with both readings in the next such month and the year", () => {
    // NOW is 22 December 2026: March is next year's, December this year's.
    for (const text of ["March", "until March", "till mar"]) {
      expect(() => parseUserDate(text, NOW), text).toThrow(/can mean 2027-03-01 or 2027-03-31, so nothing was prepared/);
    }
    expect(() => parseUserDate("december", NOW)).toThrow(/2026-12-01 or 2026-12-31/);
    expect(() => parseUserDate("Feb", NOW)).toThrow(/2027-02-01 or 2027-02-28/);
    // Anything else keeps its own message.
    expect(() => parseUserDate("Marching", NOW)).toThrow(/not one the app can read/);
  });
});
