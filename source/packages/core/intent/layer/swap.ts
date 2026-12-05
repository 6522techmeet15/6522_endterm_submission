import { formatUnits } from "ethers";
import { formatUsdCents } from "../../pricing/eth-usd.js";
import type { ClarificationChoice, FieldConfirmation, FieldProvenance, GroundContext, JudgeRequest, SwapGroundOutcome, SwapSide, SwapToGround, ValueSource } from "../layer.js";
import { buildLedger, type Ledger } from "./ledger.js";
import type { Lexicon } from "./lexicon.js";
import { amountConfirmPrompt, amountShownOf, assetMatches, field, groundAmountByOrigin, type Proposal } from "./match.js";
import { askAgain, askWhy, computedFor, judgeSaysYes, judgeWindow, noteFor, outsideSource, paidBefore, paidNote } from "./origin.js";
import { excerpt } from "./reader.js";
import type { ChatRecord } from "./record.js";

/**
 * intent-v13 for swaps. Code checks where each value came from, as for transfers: the exact amount with match.ts's
 * amount rules (a number tied to that asset, worked out with compute_amount, from pasted text or a document), and
 * where each of the two assets was named: typed, pasted, or not at all. There is no recipient: a swap always pays out
 * to the user. Whether the user asked for this swap, now, in this direction, and still wants it is the judge's
 * (origin.ts), with the same rules: anything but a clear yes asks the user with buttons.
 *
 * An asset the user did not name is not refused: people leave out the obvious side ("buy 100 usdc", "swap 0.1 for
 * usdc", "sell 50 usdc" all mean ETH on the other side) or name a token in other words ("usd coin"). The card warns that
 * the assistant chose it, and the judge is told, so it answers values_match true only when the user's messages ask for
 * that asset or leave it open.
 */
export function groundSwapV13(s: SwapToGround, ctx: GroundContext, record: ChatRecord, lex: Lexicon): SwapGroundOutcome {
  const ledger = buildLedger(record.messages(), lex);
  const exact = exactProposal(s);
  const origin = groundAmountByOrigin(exact, ledger, record, lex, computedFor(exact, record, lex, ledger), false);
  // Only questions come back here (an amount with two readings, another currency).
  if ("out" in origin) return origin.out as SwapGroundOutcome;
  const pay = assetField("pay", s.pay, ledger);
  const receive = assetField("receive", s.receive, ledger);

  const provenance: FieldProvenance[] = [pay, receive, origin.amount];
  // Only the amount can need a tick: an asset is typed, only pasted (the paste warning) or chosen by the assistant (a
  // warning line on the card, which the user reads before approving).
  const amountPasted = origin.amount.sources.length > 0 && origin.amount.sources.every((x) => x.kind === "pasted");
  const confirmations: FieldConfirmation[] =
    origin.amount.decision === "confirm" && !amountPasted ? [{ field: "amount", prompt: amountConfirmPrompt(origin, exact) }] : [];
  const claim = `v13swap|${sideKey(s.pay)}|${sideKey(s.receive)}|${s.exact}|${s.amountRaw}`;
  const out = { kind: "intent" as const, provenance, confirmations, claim };
  if (ctx.purpose === "check") return out;


  // The judge reads from the earliest message holding the amount or an asset.
  const turns = [...origin.turns, ...[pay, receive].flatMap((f) => f.sources.flatMap((x) => (x.kind === "user" || x.kind === "pasted" ? [x.turnId] : [])))];
  const window = judgeWindow(record, turns);
  const shown = swapShown(s);
  // Exactly this swap may already have been made in this chat: only a message after it can ask for it again (#493).
  const paid = paidBefore(ctx, record, claim, window);
  const again = (): SwapGroundOutcome => askAgain(`swap ${shown}`, [
    { label: `Swap ${shown} again`, reply: `Yes, swap the ${amountShownOf(exact)} again.`, proceed: true },
    { label: "Don't swap", reply: "No, don't swap." },
  ], "swap");
  if (paid !== undefined && paid >= window.length) return again();
  const request: JudgeRequest = {
    messages: window.map((x) => x.text),
    proposal: { swap: shown, ...noteFor(provenance, "swap", [...unnamedNotes(s, pay, receive), ...(paid === undefined ? [] : [paidNote(paid, "swap")])]) },
  };
  const judge = window.length === 0 ? "unavailable" : ctx.judge;
  if (judge === undefined) return { kind: "needs_judge", request };

  if (judge === "unavailable" || !judgeSaysYes(judge)) {
    if (paid !== undefined) return again();
    // As a payment's Send button: the reply names only the amount, so a click never makes an asset that came from
    // pasted text look typed by the user. The label shows the full swap.
    const choices: ClarificationChoice[] = [
      { label: `Swap ${shown}`, reply: `Yes, swap the ${amountShownOf(exact)}.`, proceed: true },
      { label: "Don't swap", reply: "No, don't swap." },
    ];
    return {
      kind: "clarification",
      missing: ["amount"],
      questions: [`ETHPS could not confirm the user asked for this swap now. Ask the user whether to swap ${shown}; the page shows the answers as buttons.`],
      reasons: [{ field: "amount", code: "NOT_ASKED", choices, why: askWhy(window.length, judge, false, outsideSource(provenance), "swap") }],
    };
  }
  // One request swaps once: a repeat backs a card only when the judge cites a message sent after the earlier swap.
  const index = (judge.asked_in_message as number) - 1;
  const cited = window[index]?.m;
  if (paid !== undefined && (!cited || index < paid)) return again();
  if (!cited) return { ...out, claim };
  const words = cited.typed.trim() !== "" ? { asked: excerpt(cited.typed, 140) } : { pastedRequest: excerpt(cited.pasted.join("\n"), 140) };
  return { ...out, claim: `${claim}|${cited.turnId}`, ...words };
}

/** The exact amount as match.ts's amount rules read it: the user's dollars when the ETH paid was converted from them. */
function exactProposal(s: SwapToGround): Proposal {
  if (s.usdCents === undefined) return proposalOf(s.exact === "pay" ? s.pay : s.receive, s.amountRaw);
  return { recipient: "", asset: { kind: "usd" }, base: s.usdCents, decimals: 2, text: `$${formatUsdCents(s.usdCents)}` };
}

/** One side as match.ts's amount rules read it. `base` is the amount when it is the exact side. */
function proposalOf(side: SwapSide, base: bigint): Proposal {
  const decimals = side.kind === "eth" ? 18 : side.decimals;
  return {
    recipient: "",
    asset: side.kind === "eth" ? { kind: "eth" } : { kind: "token", address: side.address.toLowerCase(), label: side.label.toLowerCase() },
    base,
    decimals,
    text: `${formatUnits(base, decimals)} ${sideName(side)}`,
  };
}

/**
 * An asset of the swap against where the user named it: typed (ok), only pasted (the paste warning), or nowhere: the
 * assistant chose it, which the card shows as a warning line (no sources, decision "confirm", never refused).
 */
function assetField(name: "pay" | "receive", side: SwapSide, ledger: Ledger): FieldProvenance {
  const p = proposalOf(side, 0n);
  const typed: ValueSource[] = ledger.typed.filter((t) => t.reading.assetsNamed.some((a) => assetMatches(a, p))).map((t) => ({ kind: "user", turnId: t.turnId, quote: t.quote }));
  if (typed.length) return field(name, typed);
  const pasted: ValueSource[] = ledger.pasted.filter((t) => t.reading.assetsNamed.some((a) => assetMatches(a, p))).map((t) => ({ kind: "pasted", turnId: t.turnId }));
  if (pasted.length) return field(name, pasted);
  return { field: name, sources: [], decision: "confirm", label: `You did not name ${sideName(side)} in this chat: the assistant chose it. Check it.` };
}

/** For the judge, written by code: each asset the user did not name, which the assistant chose (assetField). */
function unnamedNotes(s: SwapToGround, pay: FieldProvenance, receive: FieldProvenance): string[] {
  return [[pay, s.pay, "pay with"], [receive, s.receive, "receive"]].flatMap(([f, side, what]) =>
    (f as FieldProvenance).sources.length === 0
      ? [`the user's messages do not name ${sideName(side as SwapSide)}; the assistant chose it as the asset to ${what as string}. Answer values_match true only if the user's messages ask for this asset or leave it open, and false if they name a different one`]
      : [],
  );
}

/** The swap as the judge and the buttons read it: "exactly 0.1 ETH for USDC", "ETH for exactly 100 USDC". */
export function swapShown(s: SwapToGround): string {
  const amount = (side: SwapSide) => formatUnits(s.amountRaw, side.kind === "eth" ? 18 : side.decimals);
  if (s.usdCents !== undefined) return `exactly ${amountShownOf(exactProposal(s))} for ${sideName(s.receive)}`;
  return s.exact === "pay"
    ? `exactly ${amount(s.pay)} ${sideName(s.pay)} for ${sideName(s.receive)}`
    : `${sideName(s.pay)} for exactly ${amount(s.receive)} ${sideName(s.receive)}`;
}

const sideName = (side: SwapSide): string => (side.kind === "eth" ? "ETH" : side.label);
const sideKey = (side: SwapSide): string => (side.kind === "eth" ? "eth" : side.address.toLowerCase());
