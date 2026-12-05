import type { ClarificationChoice, FieldProvenance, GroundContext, GroundOutcome, JudgeAnswer, JudgeRequest, ValueSource } from "../layer.js";
import { asEnsRecipient, ensRecipientStep } from "../ens-recipient.js";
import { normalizeTransferProposal } from "../proposal.js";
import { withSimilarContacts } from "../similar-contacts.js";
import { buildLedger, type Ledger } from "./ledger.js";
import type { Lexicon } from "./lexicon.js";
import { findFormula, formulaLabel, formulaPrompt } from "./formula.js";
import { amountShownOf, groundByOrigin, missingReasons, proposalOf, refuse, type AmountOrigin, type ComputedAmount, type Normalized, type Proposal } from "./match.js";
import { excerpt } from "./reader.js";
import type { ChatRecord, StoredMessage } from "./record.js";
import { asksForUsd, convertedFor, groundUsdTransfer, otherCurrency, wroteOtherCurrency } from "./usd.js";
import { asksForWholeBalance, groundWholeBalance } from "./whole-balance.js";

/**
 * intent-v13. Code checks where each value came from (match.ts groundByOrigin) and keeps every deterministic rule
 * (exact numbers, a number tied only to a known asset written next to it, checksums, ENS, compute_amount, one card
 * per payment). Whether the user asked for this payment, now, and still wants it is answered by the judge: a
 * separate model call that reads the user's messages as they sent them, typed words and pasted text alike, with
 * each pasted span marked <pasted>…</pasted> (never documents, tool results or the assistant's replies). Code
 * decides from the judge's fields (`judgeSaysYes`); "no", "unsure" or a judge that could not run
 * asks the user, with buttons. A value that came from pasted text gets the card's paste warning whatever the judge says
 * (a warning, not a tick: match.ts groundByOrigin).
 *
 * Pasted text: every message with pasted text, only pasted or with typed words, goes to the judge whole, so it can tell
 * which pasted payment was meant or catch a typed instruction that conflicts with the paste ("is this a scam?", "not
 * this one").
 *
 * No sentence grammar is used: the word lists of reader.ts and the frames of ledger.ts play no part here. The
 * reader is used only for the values in each message (numbers, units, contacts, addresses).
 */

/** At most this many user messages go to the judge (the newest). */
const MAX_JUDGE_MESSAGES = 12;
/** When no value of the payment is in a message (all from a document), this many of the newest user messages. */
const OUTSIDE_ONLY_MESSAGES = 6;
/** The longest message the judge takes (the chat server's intent_judge.MAX_MESSAGE_CHARS): longer ones are cut. */
const MAX_JUDGE_CHARS = 2000;

interface Seen {
  p?: Proposal;
  turns: readonly string[];
  /** The message the judge cited as the request, once it said yes. */
  cited?: string;
}

export function groundTransferV13(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome {
  const step = ensRecipientStep(args, ctx);
  if (step.kind === "needs_ens" || step.kind === "invalid") return step;
  const plain = step.kind === "none" ? args : step.args;
  const seen: Seen = { turns: [] };
  let out = withSimilarContacts(groundAmount(plain, ctx, record, lex, seen), plain, ctx.addressBook);
  if (step.kind !== "none") out = asEnsRecipient(out, step.ens, ctx);
  if (out.kind !== "intent" || !seen.p) return out;
  // As the user would name it: an ENS name they typed, else the contact whose address is paid (the model often passes
  // the contact's address; a hosted judge then sees the user's <CONTACT_1>, and must see the same placeholder here).
  const contact = ctx.addressBook.entries().find((e) => e.address.toLowerCase() === seen.p?.recipient)?.name;
  const recipientShown = step.kind !== "none" ? step.ens.name : contact ?? String((plain as { recipient?: unknown }).recipient ?? "");
  return withTimingTick(judgeStep(out, seen, recipientShown, ctx, record), ctx, record, seen.cited);
}

/**
 * A scheduled or recurring payment the user's typed words never asked to be paid later or to repeat ("send rahul 0.1",
 * proposed as every day) still gets its card, with a tick on its timing: a standing permission is only made when the
 * user confirms it. The words are the ones the chat server used to require (llm_guardrails/tool_calls.py, before
 * intent-v13): a list, so a miss costs the user one tick, never a refusal. Only the message the judge cited as the
 * request is read (all typed messages when there is none), and everyday words that rarely mean timing ("each",
 * "next", "may", "today", "have a good day") are left out or need a time word after them (#404): a word in some other
 * message must not leave a recurring payment without its tick.
 */
const REPEAT_WORDS =
  /\b(?:every|daily|weekly|bi-?weekly|fortnightly|monthly|semi-?monthly|quarterly|yearly|annually|nightly|hourly|twice|recurring|repeat\w*|subscription|regularly|standing\s+order|keep\s+(?:sending|paying)|from\s+now\s+on|per\s+(?:day|week|month|year)|each\s+(?:day|week|month|year|morning|evening|night|(?:mon|tues|wednes|thurs|fri|satur|sun)day))\b/i;
const LATER_WORDS =
  /\b(?:tomorrow|tonight|next\s+(?:week|month|year|time|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|later|schedule[ds]?|noon|midnight|morning|afternoon|evening|night|weekend|end\s+of|birthday|on\s+(?:the\s+)?\d|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|in\s+(?:\d+|an?|a\s+few|a\s+couple\s+of)\s*(?:minutes?|hours?|days?|weeks?|months?)|(?:mon|tues|wednes|thurs|fri|satur|sun)day|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may\s+\d{1,2}(?:st|nd|rd|th)?|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2})\b/i;

function withTimingTick(out: GroundOutcome, ctx: GroundContext, record: ChatRecord, citedTurn?: string): GroundOutcome {
  if (out.kind !== "intent" || ctx.timing === undefined || ctx.purpose === "check") return out;
  const messages = record.messages();
  const cited = citedTurn === undefined ? undefined : messages.find((m) => m.turnId === citedTurn);
  const typed = (cited ? [cited] : messages).map((m) => m.typed).join("\n");
  const asked = ctx.timing === "repeat" ? REPEAT_WORDS.test(typed) : REPEAT_WORDS.test(typed) || LATER_WORDS.test(typed);
  if (asked) return out;
  const how = ctx.when ?? (ctx.timing === "repeat" ? "repeatedly" : "later");
  const timingTick =
    ctx.timing === "repeat"
      ? `My messages did not say this repeats. I want it paid ${how}.`
      : `My messages did not say when to pay this. I want it paid ${how}.`;
  return { ...out, timingTick };
}

function groundAmount(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon, seen: Seen): GroundOutcome {
  const via = (n: Normalized, p: Proposal, ledger: Ledger, amount?: AmountOrigin): GroundOutcome => {
    const g = groundByOrigin(n, p, ledger, record, lex, computedFor(p, record, lex, ledger), amount);
    seen.p = p;
    seen.turns = g.turns;
    return g.out;
  };
  // Before dollars: wholeBalance with amountUsd is refused there as two amounts.
  if (asksForWholeBalance(args)) return groundWholeBalance(args, ctx, record, lex, via);
  if (asksForUsd(args)) return groundUsdTransfer(args, ctx, record, lex, via);
  const n = normalizeTransferProposal(args, ctx);
  if (n.kind === "invalid" || n.kind === "needs_token") return n;
  if (n.kind === "clarification") {
    const out: GroundOutcome = { kind: "clarification", missing: n.missing, questions: n.questions, reasons: missingReasons(args, n.missing, ctx) };
    // No amount, and the user's request gave it in another currency: ask for it in dollars or ETH, or the rate (#551).
    return n.missing.includes("amount") && wroteOtherCurrency(buildLedger(record.messages(), lex)) ? withOtherCurrency(out) : out;
  }
  const p = proposalOf(n.intent, ctx.token);
  if (!p) return refuse([["amount", "NOT_CHOSEN_BY_USER", "The token could not be checked. Ask the user which token to send.", "Not proposed: ETHPS could not check this token. Say which token to send."]]);
  const ledger = buildLedger(record.messages(), lex);
  // "100 INR" proposed as 100 ETH or 100 tokens: the same question, before the value checks tick it.
  if (wroteOtherCurrency(ledger, p)) return otherCurrency();
  return via(n, p, ledger);
}

/** A missing-value clarification whose amount question becomes the other-currency one; its other fields stay. */
function withOtherCurrency(out: Extract<GroundOutcome, { kind: "clarification" }>): GroundOutcome {
  const other = otherCurrency() as Extract<GroundOutcome, { kind: "clarification" }>;
  const rest = out.reasons.filter((r) => r.field !== "amount");
  return {
    kind: "clarification",
    missing: out.missing,
    questions: [...out.questions.filter((_, i) => out.reasons[i]?.field !== "amount"), ...other.questions],
    reasons: [...rest, ...other.reasons],
  };
}

/**
 * compute_amount: a formula whose result is the proposal's amount and which starts from a value the user typed (or a
 * tool's number). Else compute_usd_to_eth: the proposal's ETH is dollars the user typed, converted (usd.ts).
 */
export function computedFor(p: Proposal, record: ChatRecord, lex: Lexicon, ledger: Ledger) {
  return (typed: Parameters<typeof findFormula>[3]["amounts"], sinceTurn: string): ComputedAmount | null => {
    const match = findFormula(p, record, lex, { amounts: typed, tools: true, sinceTurn, anyStart: true });
    if (!match) return convertedFor(p, record, ledger);
    const quote = ledger.typed.at(-1)?.quote ?? "";
    const source: ValueSource = { kind: "computed", turnId: match.formula.turnId, formula: match.shown, quote, from: match.from };
    return { source, prompt: formulaPrompt(match, p, quote), label: formulaLabel(match, quote) };
  };
}

/* ---------------------------------------------------------------- the judge step */

function judgeStep(
  out: Extract<GroundOutcome, { kind: "intent" }>,
  seen: Seen,
  recipientShown: string,
  ctx: GroundContext,
  record: ChatRecord,
): GroundOutcome {
  const p = seen.p as Proposal;
  const turns = seen.turns;
  const claim = out.claim as string;
  const amountShown = amountShownOf(p);
  // check_transfer only reports, and creates no card: the judge runs for proposals.
  if (ctx.purpose === "check") return out;
  const window = judgeWindow(record, turns);
  // Exactly this payment may already have been paid in this chat: only a message after it can ask for it again (#493).
  const paid = paidBefore(ctx, record, claim, window);
  const again = (): GroundOutcome => askAgain(`send ${amountShown} to ${recipientShown}`, [
    { label: `Send ${amountShown} to ${recipientShown} again`, reply: `Yes, send the ${amountShown} again.`, proceed: true },
    { label: "Don't send it", reply: "No, don't send it." },
  ], "payment");
  if (paid !== undefined && paid >= window.length) return again();
  const request: JudgeRequest = {
    messages: window.map((x) => x.text),
    proposal: {
      recipient: recipientShown,
      amount: amountShown,
      ...noteFor(out.provenance, "payment", paid === undefined ? [] : [paidNote(paid, "payment")]),
      ...(ctx.when !== undefined ? { when: ctx.when } : {}),
    },
  };
  // No message with any text: nothing for the judge to read, so the user is asked straight away.
  const judge = window.length === 0 ? "unavailable" : ctx.judge;
  if (judge === undefined) return { kind: "needs_judge", request };

  // The reply never names the recipient: clicking it must not make a value from a document or pasted text look
  // typed by the user (its card keeps the tick naming that source). The label shows the full payment.
  const choices: ClarificationChoice[] = [
    { label: `Send ${amountShown} to ${recipientShown}`, reply: `Yes, send the ${amountShown}.`, proceed: true },
    { label: "Don't send it", reply: "No, don't send it." },
  ];
  if (judge === "unavailable" || !judgeSaysYes(judge, ctx.when !== undefined)) {
    if (paid !== undefined) return again();
    const why = window.length === 0
      ? "The user sent no message asking for this payment."
      : judge === "unavailable"
        ? "ETHPS could not check that the user asked for this payment."
        : "The user's messages do not ask for this payment now, or a later message changed or cancelled it.";
    return {
      kind: "clarification",
      missing: ["amount"],
      questions: [`${why} Ask the user whether to send ${amountShown} to ${recipientShown}; the page shows the answers as buttons.`],
      reasons: [{ field: "amount", code: "NOT_ASKED", choices, why: askWhy(window.length, judge, ctx.when !== undefined, outsideSource(out.provenance)) }],
    };
  }
  // One request pays once. An identical card still open is returned by the controller instead of a second one; an
  // identical payment that may already have paid backs a new card only when the judge cites a message sent after it
  // (paidBefore). Such a repeat the user asked for again gets its card, with the controller's warning on it.
  // The card says "You asked" only with the user's own typed words; a request that was only pasted is named as pasted.
  const index = (judge.asked_in_message as number) - 1;
  const cited = window[index]?.m;
  if (paid !== undefined && (!cited || index < paid)) return again();
  if (!cited) return { ...out, claim };
  const words = cited.typed.trim() !== "" ? { asked: excerpt(cited.typed, 140) } : { pastedRequest: excerpt(cited.pasted.join("\n"), 140) };
  seen.cited = cited.turnId;
  return { ...out, claim: `${claim}|${cited.turnId}`, ...words };
}

/**
 * One request pays once (#493). `ctx.paidIn` names the turn in which this chat's newest proposal for exactly this
 * payment or swap (`claim`: its values, before any cited message is added) was made, when it may already have paid.
 * Returns how many of the judge's `window` messages were sent at or before that turn: only a later one can ask for it
 * again. Undefined when nothing identical was paid, or that turn is no longer in the chat (a forgotten turn).
 */
export function paidBefore(ctx: GroundContext, record: ChatRecord, claim: string, window: readonly { m: StoredMessage }[]): number | undefined {
  const turnId = ctx.paidIn?.(claim);
  if (turnId === undefined) return undefined;
  const at = record.turnIndex(turnId);
  if (at < 0) return undefined;
  return window.filter((x) => record.turnIndex(x.m.turnId) <= at).length;
}

/** For the judge, written by code: the identical payment or swap already made, and which messages may ask again. */
export function paidNote(before: number, what: "payment" | "swap"): string {
  const done = what === "swap" ? "made" : "sent";
  return before === 0
    ? `exactly this ${what} was already ${done} in this chat before these messages. Answer yes only if one of these messages asks for it again, and give that message's number`
    : `exactly this ${what} was already ${done} in this chat after message ${before}, and messages up to ${before} are already paid for. Answer yes only if a later message asks for it again, and give that message's number`;
}

/**
 * Exactly this payment or swap was already paid in this chat, and no message the user sent after it asks for it again
 * (#493): nothing is proposed, and the user is asked with buttons. A click sends a new message, which the judge then
 * reads as the request. `doing`: "send 0.4 ETH to Rahul" or "swap …".
 */
export function askAgain(doing: string, choices: ClarificationChoice[], what: "payment" | "swap"): GroundOutcome & { kind: "clarification" } {
  const done = what === "swap" ? "made" : "sent";
  return {
    kind: "clarification",
    missing: ["amount"],
    questions: [
      `Exactly this ${what} was already ${done} earlier in this chat, and no message the user sent since asks for it again, so it was not proposed. Do not propose it again: ask the user whether to ${doing} a second time; the page shows the answers as buttons.`,
    ],
    reasons: [{
      field: "amount",
      code: "NOT_ASKED",
      choices,
      why: `You already ${what === "swap" ? "made" : "sent"} exactly this ${what} earlier in this chat, and none of your messages since asks for it again, so ETHPS did not prepare it a second time.`,
    }],
  };
}

/**
 * The user messages the judge reads: from the earliest one that holds a value of the proposal (`turns`), or the newest
 * few when none does, at most MAX_JUDGE_MESSAGES.
 */
export function judgeWindow(record: ChatRecord, turns: readonly string[]): { m: StoredMessage; text: string }[] {
  const sent = record.messages().map((m) => ({ m, text: judgeText(m) })).filter((x) => x.text !== "");
  const indexes = turns.map((t) => sent.findIndex((x) => x.m.turnId === t)).filter((i) => i >= 0);
  const from = indexes.length ? Math.min(...indexes) : Math.max(0, sent.length - OUTSIDE_ONLY_MESSAGES);
  return sent.slice(Math.max(from, sent.length - MAX_JUDGE_MESSAGES));
}

/** An attachment's tag (entries.ts buildUserText), sent as a pasted part: not words of the message. */
const ATTACHMENT_TAGS = /^\s*(?:<(?:document|link) id="[0-9a-f]{32}" [^>]*\/>\s*)+$/;
/** A pasted-span marker written inside the message: pasted text must not end its own span early or open one. */
const PASTED_MARKER = /<(\/?pasted)>/gi;

/**
 * A user message as the judge reads it: typed words as written, each pasted span inside <pasted>…</pasted>, in the
 * order sent, cut to MAX_JUDGE_CHARS. Attachment tags are left out (the judge reads no documents).
 */
export function judgeText(m: Pick<StoredMessage, "parts">): string {
  let out = "";
  for (const p of m.parts) {
    if (p.text === "" || (p.origin === "pasted" && ATTACHMENT_TAGS.test(p.text))) continue;
    const text = p.text.replace(PASTED_MARKER, "‹$1>");
    const marks = p.origin === "pasted" ? "<pasted></pasted>".length : 0;
    const room = MAX_JUDGE_CHARS - out.length - marks;
    if (room <= 1) break;
    const fitted = text.length > room ? `${text.slice(0, room - 1)}…` : text;
    out += p.origin === "pasted" ? `<pasted>${fitted}</pasted>` : fitted;
    if (fitted !== text) break;
  }
  return out.trim() === "" || /^\s*(?:<pasted>\s*<\/pasted>\s*)*$/.test(out) ? "" : out.trim();
}

/**
 * Code decides from the judge's fields; none counts alone. A card only when the judge says yes, reads the
 * message as a request (not a question, a past payment, someone else
 * paying, a plan for later), and finds it still wanted with the values in their places.
 */
export function judgeSaysYes(a: JudgeAnswer, later = false): boolean {
  return (
    a.verdict === "yes" &&
    // A recurring or scheduled payment (code describes it as such to the judge) may be read as "later_or_recurring".
    (a.request_type === "request" || (later && a.request_type === "later_or_recurring")) &&
    a.still_wanted === true &&
    a.values_match === true
  );
}

/**
 * Why the user is asked, for the user, from the judge's fields (never its own `reason` text, which is model output and,
 * with a hosted model, holds placeholders). The most specific field that failed wins. `from`: where the payment's
 * values came from when not typed, named in place of the judge's plain doubt.
 */
export function askWhy(shown: number, judge: JudgeAnswer | "unavailable", later: boolean, from?: "pasted" | "document", what: "payment" | "swap" = "payment"): string {
  if (shown === 0) return `None of your messages asks for this ${what}, so ETHPS asks you first.`;
  if (judge === "unavailable") return `ETHPS could not run its check that you asked for this ${what}, so it asks you instead.`;
  if (judge.still_wanted === false) return `A later message of yours seems to change or cancel this ${what}.`;
  if (judge.values_match === false) return what === "swap" ? "The amount or tokens differ from what you wrote." : "The amount or recipient differs from what you wrote.";
  const READ_AS: Record<string, string> = {
    question: "a question, not a request to pay",
    past_event: "a payment already made",
    someone_else_pays: "someone else paying",
    hypothetical_or_advice: "a what-if or a request for advice",
    later_or_recurring: "a payment for later, not now",
  };
  const readAs = judge.request_type !== undefined && !(later && judge.request_type === "later_or_recurring") ? READ_AS[judge.request_type] : undefined;
  if (readAs) return `Your message reads as ${readAs}.`;
  if (from && judge.verdict === "unsure") return `This ${what}'s details come from ${from === "pasted" ? "text you pasted" : "a document you shared"}, so ETHPS checks with you first.`;
  if (judge.verdict === "unsure") return `ETHPS's check was not sure that you asked for this ${what}.`;
  return `None of your messages clearly asks for this ${what}.`;
}

/** Pasted text or a document, when the proposal's recipient or amount came from one (pasted named first). */
export function outsideSource(provenance: readonly FieldProvenance[]): "pasted" | "document" | undefined {
  const kinds = new Set(provenance.flatMap((f) => f.sources.map((s) => s.kind)));
  return kinds.has("pasted") ? "pasted" : kinds.has("document") ? "document" : undefined;
}

/** Where values came from, when not from the typed messages: written by code, for the judge. */
export function noteFor(provenance: readonly FieldProvenance[], what: "payment" | "swap" = "payment", extra: readonly string[] = []): { note?: string } {
  const notes = new Set<string>(extra);
  for (const f of provenance) {
    // A whole balance is "ok" by code's reading of the words (whole-balance.ts); the judge reads them too.
    if (f.sources.some((s) => s.kind === "balance")) {
      notes.add("the amount is the user's whole balance of this asset, which code read from the chain (less the network fee, for ETH). Answer values_match true only if the user's own typed words ask to send all of it, not a part");
    }
    if (f.decision !== "confirm") continue;
    for (const s of f.sources) {
      if (s.kind === "document") notes.add(`the ${f.field} comes from a document the user shared (${s.field}${s.page !== undefined ? `, page ${s.page}` : ""}), and code checked it is in it`);
      if (s.kind === "pasted") notes.add(`the ${f.field} comes from text the user pasted, and code checked it is in it`);
      if (s.kind === "computed") notes.add(`the amount was worked out with a formula that code computed: ${s.formula}`);
      if (s.kind === "tool") notes.add(`the ${f.field} comes from the result of the ${s.tool} tool`);
      if (s.kind === "reading") {
        notes.add(
          s.workedOut
            ? `the ${f.field} is not written as an amount in the user's messages: it is the assistant's reading of them. Answer values_match true only if the user's messages ask for exactly this ${f.field}`
            : `the ${f.field} is a number the user typed for a different asset; this payment uses it for this one`,
        );
      }
    }
  }
  return notes.size ? { note: `${[...notes].join("; ")}. Judge only whether the user asked for this ${what} now and still wants it.` } : {};
}

