import type { GroundContext, GroundOutcome } from "../layer.js";
import { formatUsdCents, parseUsdCents, usdCentsToWei } from "../../pricing/eth-usd.js";
import { normalizeTransferProposal } from "../proposal.js";
import { buildLedger, type Ledger } from "./ledger.js";
import { isUsdWord, type Lexicon } from "./lexicon.js";
import { groundOnLedger, missingReasons, refuse, type ComputedAmount, type Normalized, type Proposal } from "./match.js";
import { isFiatWord } from "./currencies.js";
import { decimalToBaseUnits } from "./reader.js";
import type { ChatRecord } from "./record.js";

/**
 * A dollar amount paid in ETH ("pay $10 to Rahul"). A dollar request is read exactly as an ETH request
 * (match.ts, with US dollars as the amount's asset): the proposal must match one open request the user
 * typed, recipient and amount together; questions, someone else paying and cancels are no request;
 * values from documents or pasted text need the user's tick; a message that changed its own request
 * needs ticks on both.
 *
 * The model passes the dollar amount the user wrote (`amountUsd`); it never supplies a price or an ETH
 * figure for it.
 * - First call (no `ctx.ethUsd`): only the arguments are checked, then `needs_price`. Trusted code reads
 *   the ETH/USD price from the app's own feed and calls again.
 * - Second call: the ETH amount is the dollar amount at that price, rounded up to the next wei
 *   (`usdCentsToWei`), and the dollars are checked against the user's words. Only "$", "usd", "dollar(s)"
 *   and "buck(s)" are dollars; a number with no currency is never dollars.
 * - A number the user wrote in another currency (₹, €, rupees…) is never converted: the page asks the user for the
 *   amount in US dollars or ETH, or the exchange rate (otherCurrency).
 */

/** Other fiat currencies: a dollar amount is never read from a number written in one of these. */
/** Money other than US dollars: the full ISO 4217 list, names and signs (currencies.ts). */
const OTHER_FIAT = { has: isFiatWord };

/** True when the arguments ask for a dollar amount (they carry `amountUsd`). */
export function asksForUsd(args: unknown): boolean {
  return typeof args === "object" && args !== null && !Array.isArray(args) && Object.hasOwn(args, "amountUsd");
}

/** Whether the user typed an amount in US dollars anywhere in the chat. */
export function userWroteUsd(record: ChatRecord, lex: Lexicon): boolean {
  return buildLedger(record.messages(), lex).typed.some((t) => t.reading.amounts.some((a) => a.asset.kind === "other" && isUsdWord(a.asset.word)));
}

const invalid = (message: string): GroundOutcome => ({ kind: "invalid", code: "INVALID_ARGUMENTS", message, details: [] });

/**
 * The arguments of a dollar transfer with the dollars converted to `amountWei` at `ctx.ethUsd` (rounded up to the next
 * wei), or why not: an invalid form, or `needs_price` until trusted code has read the price. Checks only the arguments;
 * whether the user asked for these dollars is the layer's to decide.
 */
export function usdTransferArgs(
  args: unknown,
  ctx: GroundContext,
): { readonly kind: "converted"; readonly args: Record<string, unknown>; readonly cents: bigint } | Extract<GroundOutcome, { kind: "invalid" | "needs_price" }> {
  const { amountUsd, ...rest } = args as Record<string, unknown>;
  if (typeof amountUsd !== "string") return invalidArgs("amountUsd must be the dollar amount as a string, such as \"10\".");
  for (const other of ["amountEth", "amountWei", "amount"] as const) {
    if (rest[other] !== undefined) return invalidArgs(`Give amountUsd or ${other}, not both. For dollars give only amountUsd.`);
  }
  const token = typeof rest.token === "string" ? rest.token.trim().toUpperCase() : undefined;
  if (rest.token !== undefined && token !== "ETH" && token !== ctx.nativeSymbol?.toUpperCase()) {
    return invalidArgs("amountUsd pays dollars in ETH only. Omit `token`.");
  }
  if (rest.action !== undefined && rest.action !== "transfer_eth") return invalidArgs("amountUsd pays dollars in ETH only. Use transfer_eth or omit `action`.");
  const cents = parseUsdCents(amountUsd);
  if (cents === null) {
    return invalidArgs("amountUsd must be a plain positive dollar amount with at most two decimals, such as \"10\" or \"12.50\" (no sign, spaces, commas, $ or exponent). To pay a worked-out dollar amount, get it from compute_amount with for: \"amountUsd\", which gives whole cents.");
  }
  if (!ctx.ethUsd) return { kind: "needs_price", usdCents: cents.toString() };
  return { kind: "converted", args: { ...rest, amountWei: usdCentsToWei(cents, ctx.ethUsd).toString() }, cents };
}

const invalidArgs = (message: string) => ({ kind: "invalid" as const, code: "INVALID_ARGUMENTS" as const, message, details: [] as const });

/** A proposal with `amountUsd`: checked, converted at `ctx.ethUsd`, and grounded on the user's words. */
/**
 * `via`: how the dollar proposal is matched against the chat once converted (intent-v13 passes its value-origin
 * step). Without it, the frames of the ledger (groundOnLedger), as before.
 */
export function groundUsdTransfer(
  args: unknown,
  ctx: GroundContext,
  record: ChatRecord,
  lex: Lexicon,
  via?: (n: Normalized, p: Proposal, ledger: Ledger) => GroundOutcome,
): GroundOutcome {
  const usd = usdTransferArgs(args, ctx);
  if (usd.kind !== "converted") return usd;
  const { cents } = usd;
  const n = normalizeTransferProposal(usd.args, ctx);
  if (n.kind === "invalid" || n.kind === "needs_token") return n;
  if (n.kind === "clarification") {
    return { kind: "clarification", missing: n.missing, questions: n.questions, reasons: missingReasons(args, n.missing, ctx) };
  }
  if (n.intent.kind !== "native_transfer") return invalid("amountUsd pays dollars in ETH only. Omit `token`.");
  // The proposal's amount is the dollars, in cents. The ETH amount is only in the intent.
  const p: Proposal = { recipient: n.intent.recipient.toLowerCase(), asset: { kind: "usd" }, base: cents, decimals: 2, text: `$${formatUsdCents(cents)}` };
  const ledger = buildLedger(record.messages(), lex);
  // Before the value checks: intent-v13 would otherwise tick "100 INR" as $100 and leave it to the judge.
  if (wroteOtherCurrency(ledger, p)) return otherCurrency();
  const out = via ? via(n, p, ledger) : groundOnLedger(n, p, ledger, record, lex, ctx.purpose);
  if (out.kind !== "intent") return out;
  return { ...out, usdCents: cents.toString() };
}

/**
 * An ETH amount compute_usd_to_eth worked out from dollars the user typed ("send $50 worth of ETH to Rahul"): code
 * checks the conversion's dollars against the user's words, as an amountUsd's. Only "$", "usd", "dollar(s)" and
 * "buck(s)" are dollars. A conversion of any other number counts for nothing. As a compute_amount formula, the card
 * shows how it was worked out and the user ticks it.
 */
export function convertedFor(p: Proposal, record: ChatRecord, ledger: Ledger): ComputedAmount | null {
  if (p.asset.kind !== "eth") return null;
  for (const c of record.conversions()) {
    if (c.wei !== p.base) continue;
    const typed = ledger.typed.find((t) =>
      t.reading.amounts.some((a) => a.asset.kind === "other" && isUsdWord(a.asset.word) && decimalToBaseUnits(a.decimal, 2) === c.usdCents),
    );
    if (!typed) continue;
    const shown = `${c.text} = ${p.text}`;
    return {
      source: { kind: "computed", turnId: c.turnId, formula: shown, quote: typed.quote, from: "user" },
      prompt: `${p.text} is the $${formatUsdCents(c.usdCents)} in "${typed.quote}", converted by ETHPS as ${shown}. I have checked this is what I meant.`,
      label: `Not written in your message. ETHPS converted the $${formatUsdCents(c.usdCents)} in "${typed.quote}" to ETH: ${shown}.`,
    };
  }
  return null;
}

/**
 * The question for an amount the user gave in another currency (#551). The page asks the user to type the amount in US
 * dollars or ETH, or the exchange rate (OTHER_CURRENCY is a typed question there), never with currencies as buttons.
 */
export function otherCurrency(): GroundOutcome {
  return refuse([[
    "amount",
    "OTHER_CURRENCY",
    'The user gave the amount in a currency ETHPS does not pay in, and you must not convert it yourself. Ask the user, in plain words, for the amount in US dollars or ETH, or the exchange rate to US dollars; never offer currencies as choices. Given a rate, work out the dollars with compute_amount and for: "amountUsd" (900 JPY at 1 USD = 150 JPY is "900 / 150"), and pass the amount it returns as amountUsd.',
    "Not proposed yet: you gave the amount in a currency ETHPS does not pay in. It pays in ETH, tokens or US dollars.",
  ]]);
}

/**
 * Whether the user wrote an amount in another currency (₹, rupees, euros…): any amount when `p` is absent (the proposal
 * has none), else one whose number is the proposal's ("100 INR" proposed as $100 or 100 ETH). `newest`: only the user's
 * newest typed message, for a proposal with no amount.
 */
export function wroteOtherCurrency(ledger: Ledger, p?: Proposal): boolean {
  const texts = p ? [...ledger.typed, ...ledger.pasted] : ledger.typed.slice(-1);
  return texts.some((t) =>
    t.reading.amounts.some((a) => a.asset.kind === "other" && OTHER_FIAT.has(a.asset.word.toLowerCase()) && (!p || decimalToBaseUnits(a.decimal, p.decimals) === p.base)),
  );
}
