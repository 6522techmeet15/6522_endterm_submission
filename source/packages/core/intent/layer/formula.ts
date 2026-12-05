import type { FieldProvenance, GroundContext, GroundOutcome, ValueSource } from "../layer.js";
import { ensRecipientStep } from "../ens-recipient.js";
import { normalizeTransferProposal } from "../proposal.js";
import { buildLedger, type Frame } from "./ledger.js";
import type { Lexicon } from "./lexicon.js";
import { assetMatches, proposalOf, type Proposal } from "./match.js";
import { canonicalDecimal, type AmountValue } from "./reader.js";
import type { ChatRecord, Formula } from "./record.js";

/**
 * Amounts worked out with compute_amount ("send 10 times 0.0003 ETH to Adam", "a quarter of 0.02 ETH",
 * "half my balance"). The model reads the user's words and writes the formula; code does the maths
 * (tools/amount-expression.ts) and reads the formula again from the call's own arguments (record.ts).
 *
 * A worked-out amount is accepted, with a tick, only when its formula starts from a value code can
 * place: an amount the user typed in the request it pays (recipient and asset the same), or, when that
 * request gave no amount, a number a tool returned (a balance). The card shows the formula with its
 * result, so the user checks the one thing code cannot: that the formula is what they meant.
 *
 * This needs no word list: "10 times", "thrice", "a fifth" all work. The words the reader knows
 * (half, double, split...) still make a message complex (ledger.ts); there the formula, when there is
 * one, is shown on the card too (match.ts, groundComplex).
 */

export interface FormulaMatch {
  readonly formula: Formula;
  /** Where the value the formula starts from came from. "model": neither (intent-v13 lets the judge decide). */
  readonly from: "user" | "tool" | "model";
  /** The formula and its result, as the card shows it: "0.0003 × 10 = 0.003 ETH". */
  readonly shown: string;
}

export interface FormulaStart {
  /** Amounts the user typed that the formula may start from. */
  readonly amounts: readonly AmountValue[];
  /** Whether a number from a tool result (a balance) may be the start instead. */
  readonly tools: boolean;
  /** Formulas worked out before this turn are not for this request. */
  readonly sinceTurn: string;
  /** intent-v13: a formula that starts from neither still counts (the card and the judge show it). */
  readonly anyStart?: boolean;
}

/** The newest formula whose result is the proposal's amount and which starts from an allowed value. */
export function findFormula(p: Proposal, record: ChatRecord, lex: Lexicon, start: FormulaStart): FormulaMatch | null {
  // Dollars too (#551: 100 INR at the rate the user gave is "100 / 95" = $1.05). Their ETH is converted at the live
  // price afterwards (usd.ts); the formula only shows on the card how the dollars were worked out, with a tick as for ETH.
  const since = record.turnIndex(start.sinceTurn);
  if (since < 0) return null;
  for (const formula of record.formulas()) {
    if (record.turnIndex(formula.turnId) < since) continue;
    if (!unitFits(formula.unit, p, lex)) continue;
    if (cut(formula.value, p.decimals) !== p.base) continue;
    const fromUser = formula.operands.some((o) => start.amounts.some((a) => assetMatches(a.asset, p) && canonicalDecimal(a.decimal) === o));
    const fromTool = !fromUser && start.tools && formula.operands.some((o) => record.latestToolWith((t) => t.numbers.has(o)) !== undefined);
    if (!fromUser && !fromTool && !start.anyStart) continue;
    // The formula's own result, cut to the asset's decimals ("10", not ethers' "10.0"), then the asset as p.text names it.
    const result = cutText(formula.value, p.decimals);
    const shown = p.asset.kind === "usd" ? `${formula.text} = $${result}` : `${formula.text} = ${result} ${p.text.slice(p.text.indexOf(" ") + 1)}`;
    return { formula, from: fromUser ? "user" : fromTool ? "tool" : "model", shown };
  }
  return null;
}

/**
 * A proposal whose amount is no amount the user wrote, but the result of a formula that starts from
 * the amount of an open request to the same recipient (plain ledger only; a complex one is match.ts's).
 * Null when no formula fits, so the refusal stands.
 */
export function groundWithFormula(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome | null {
  if (ensRecipientStep(args, ctx).kind !== "none") return null;
  const n = normalizeTransferProposal(args, ctx);
  if (n.kind !== "intent") return null;
  const p = proposalOf(n.intent, ctx.token);
  if (!p) return null;
  const ledger = buildLedger(record.messages(), lex);
  if (ledger.mode !== "plain") return null;

  const fits = (f: Frame) => f.open && !f.unclearAmount && !record.isUsed(f.id) && f.recipient !== undefined && f.recipient.valid && f.recipient.address === p.recipient;
  for (const frame of [...ledger.frames].reverse()) {
    if (!fits(frame)) continue;
    // A request with an amount starts from that amount, never from a tool's number in its place.
    const match = findFormula(p, record, lex, { amounts: frame.amount ? [frame.amount] : [], tools: !frame.amount, sinceTurn: frame.turnId });
    if (!match) continue;
    if (ctx.purpose === "propose") record.markUsed(frame.id);

    const recipientSource: ValueSource = frame.recipient?.contact
      ? { kind: "contact", name: frame.recipient.contact, turnId: frame.turnId }
      : { kind: "user", turnId: frame.turnId, quote: frame.quote };
    const amountSource: ValueSource = { kind: "computed", turnId: match.formula.turnId, formula: match.shown, quote: frame.quote, from: match.from };
    const provenance: FieldProvenance[] = [
      {
        field: "recipient",
        sources: [recipientSource],
        decision: "ok",
        label: recipientSource.kind === "contact" ? `Your contact ${recipientSource.name}, whom you named in the chat` : `You typed it: "${frame.quote}"`,
      },
      { field: "amount", sources: [amountSource], decision: "confirm", label: formulaLabel(match, frame.quote) },
    ];
    return {
      kind: "intent",
      intent: n.intent,
      recipientSource: n.recipientSource,
      ...(n.recipientName !== undefined ? { recipientName: n.recipientName } : {}),
      provenance,
      confirmations: [{ field: "amount", prompt: formulaPrompt(match, p, frame.quote) }],
      claim: frame.id,
    };
  }
  return null;
}

/** One line for the card: what was worked out, from what. */
export function formulaLabel(match: FormulaMatch, quote: string): string {
  const start =
    match.from === "user" ? "" : match.from === "tool" ? " It starts from a value a tool returned, not one you typed." : " It does not start from a number you typed or a tool returned: check every number in it.";
  return `Not written in your message. The assistant worked it out as ${match.shown} (ETHPS did the maths) from: "${quote}".${start}`;
}

/** The tick the user gives for a worked-out amount. */
export function formulaPrompt(match: FormulaMatch, p: Proposal, quote: string): string {
  return `${p.text} is not written in my message; the assistant worked it out as ${match.shown} from "${quote}". I have checked this is what I meant.`;
}

/** The result in the proposal's smallest unit, cut (never rounded up) to its decimals. */
function cut(decimal: string, decimals: number): bigint {
  const [int = "0", frac = ""] = decimal.split(".");
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.slice(0, decimals).padEnd(decimals, "0") || "0");
}

/** The decimal cut to `decimals` places, trailing zeros dropped: what is actually paid. */
function cutText(decimal: string, decimals: number): string {
  const [int = "0", frac = ""] = decimal.split(".");
  const kept = frac.slice(0, decimals).replace(/0+$/, "");
  return kept ? `${int}.${kept}` : int;
}

/** A unit written in the formula ("0.5 ETH * 2") must be the proposal's asset. No unit fits any. */
function unitFits(unit: string | undefined, p: Proposal, lex: Lexicon): boolean {
  if (unit === undefined) return true;
  const u = unit.toLowerCase();
  if (p.asset.kind === "eth") return lex.ethWords.has(u);
  return p.asset.kind === "token" && p.asset.label === u;
}
