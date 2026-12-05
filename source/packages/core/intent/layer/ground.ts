import { formatUnits } from "ethers";
import type { FieldProvenance, GroundContext, GroundOutcome, ValueSource } from "../layer.js";
import { asEnsRecipient, ensRecipientStep } from "../ens-recipient.js";
import { normalizeTransferProposal } from "../proposal.js";
import { withSimilarContacts } from "../similar-contacts.js";
import { buildLedger, type Frame } from "./ledger.js";
import type { Lexicon } from "./lexicon.js";
import { findFormula, groundWithFormula } from "./formula.js";
import { groundOnLedger, missingReasons, proposalOf, refuse, type FormulaLookup } from "./match.js";
import { canonicalDecimal, decimalToBaseUnits, type AmountValue } from "./reader.js";
import type { ChatRecord, ToolValues } from "./record.js";
import { asksForUsd, groundUsdTransfer, userWroteUsd } from "./usd.js";

/**
 * Grounding a transfer proposal, with no model anywhere. Code reads what the user asked (requests,
 * questions, someone else paying, cancels: reader.ts, ledger.ts) and the proposal must be one of those
 * requests (match.ts). On top of that, in this order:
 *
 * - ENS names as recipients ("send 0.1 ETH to alice.eth", #180). A recipient written like an ENS name
 *   that is no contact's exact name is looked up by trusted code first (`needs_ens`); the proposal is
 *   then grounded to that address, read with a vocabulary in which the name the user typed stands for
 *   it (lexicon.ts). So the name must be one the user wrote, like a contact, and the card asks the user
 *   to tick the address it points to (ens-recipient.ts).
 * - A name with no exact contact gets the similar saved names as choices (similar-contacts.ts).
 * - Dollar amounts paid in ETH ("pay $10 to Rahul"): a proposal with `amountUsd` is grounded by usd.ts.
 * - Amounts worked out with compute_amount ("send 10 times 0.0003 ETH to Adam", formula.ts). When a
 *   proposal's amount is refused as not the user's, a formula code read from a compute_amount call,
 *   whose result is that amount and which starts from the amount of an open request to the same
 *   recipient (or a tool's number when the request gave none), backs it; the card shows the formula
 *   and the user ticks it. Tried before tool values: a compute result is never a plain tool value.
 * - Values from tool results. When a proposal is refused because a value is not the user's, a value
 *   that any tool returned this chat (an address or a number) fills the part of an open request the
 *   user left out ("send all my ETH to Rahul", "pay the address from my last transaction 0.1 ETH"), and
 *   is accepted without a tick. A tool value never replaces a value the user wrote, never answers an
 *   unclear amount or a request already proposed, and needs an open request. Document facts keep their
 *   rules (the document's values need the user's tick).
 *
 *   Deliberately weak: an address the model made up and passed through a tool (check_address) comes
 *   back in the result and counts. The card, the first-payment wait and the wallet are what is left.
 */

/** Refusals a tool value may answer; the others (an unclear amount, a repeat) stand. */
const ANSWERABLE = new Set(["NOT_CHOSEN_BY_USER", "CONFLICTS_WITH_USER"]);

export function groundTransfer(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome {
  const out = groundUserValues(args, ctx, record, lex);
  if (out.kind !== "clarification" || !out.reasons.every((r) => ANSWERABLE.has(r.code))) return out;
  // An amount compute_amount worked out from the request's own amount (formula.ts), then tool values.
  return groundWithFormula(args, ctx, record, lex) ?? groundWithTools(args, ctx, record, lex) ?? out;
}

/** For a complex message: the formula behind a worked-out amount, starting from any amount the user typed or a tool's number. */
function formulaLookup(record: ChatRecord, lex: Lexicon): FormulaLookup {
  return (p, typed, sinceTurn) => findFormula(p, record, lex, { amounts: typed, tools: true, sinceTurn });
}

/** The proposal against the user's own words: an ENS name looked up first, then dollars or ETH and tokens. */
function groundUserValues(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome {
  const step = ensRecipientStep(args, ctx);
  if (step.kind === "needs_ens" || step.kind === "invalid") return step;
  if (step.kind === "none") return withSimilarContacts(groundAmount(args, ctx, record, lex), args, ctx.addressBook);
  return asEnsRecipient(withSimilarContacts(groundAmount(step.args, ctx, record, lex), step.args, ctx.addressBook), step.ens, ctx);
}

function groundAmount(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome {
  if (asksForUsd(args)) return groundUsdTransfer(args, ctx, record, lex);
  const out = groundEthOrToken(args, ctx, record, lex);
  // The model converted a dollar amount itself (or guessed one in ETH): say how to ask for dollars.
  if (out.kind === "clarification" && userWroteUsd(record, lex)) {
    return {
      ...out,
      questions: [
        ...out.questions,
        "The user gave the amount in US dollars. Pass that dollar amount as amountUsd (for example \"10\") and leave out amountEth; the app converts it to ETH at the live price. Never convert it yourself.",
      ],
    };
  }
  return out;
}

function groundEthOrToken(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome {
  const n = normalizeTransferProposal(args, ctx);
  if (n.kind === "invalid" || n.kind === "needs_token") return n;
  if (n.kind === "clarification") {
    return { kind: "clarification", missing: n.missing, questions: n.questions, reasons: missingReasons(args, n.missing, ctx) };
  }
  const p = proposalOf(n.intent, ctx.token);
  if (!p) return refuse([["amount", "NOT_CHOSEN_BY_USER", "The token could not be checked. Ask the user which token to send."]]);
  return groundOnLedger(n, p, buildLedger(record.messages(), lex), record, lex, ctx.purpose, formulaLookup(record, lex));
}

function groundWithTools(args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon): GroundOutcome | null {
  if (ensRecipientStep(args, ctx).kind !== "none") return null;
  const n = normalizeTransferProposal(args, ctx);
  if (n.kind !== "intent") return null;
  const { intent } = n;
  const recipient = intent.recipient.toLowerCase();
  let amount: bigint;
  let decimals: number;
  let sameAmount: (a: AmountValue) => boolean;
  if (intent.kind === "native_transfer") {
    amount = BigInt(intent.amountWei);
    decimals = 18;
    sameAmount = (a) => a.asset.kind === "eth" && a.wei === amount;
  } else {
    const token = ctx.token;
    if (!token || token.address.toLowerCase() !== intent.token.toLowerCase()) return null;
    amount = BigInt(intent.amountRaw);
    decimals = token.decimals;
    const label = token.listed ? token.label?.toLowerCase() : undefined;
    const address = intent.token.toLowerCase();
    sameAmount = (a) =>
      ((a.asset.kind === "token" && a.asset.label === label) || (a.asset.kind === "tokenAddress" && a.asset.address === address)) &&
      decimalToBaseUnits(a.decimal, decimals) === amount;
  }
  if (amount === 0n) return null;

  // The open request this proposal fills: what the user wrote must match; only what they left out comes from a tool.
  const ledger = buildLedger(record.messages(), lex);
  if (ledger.mode !== "plain") return null;
  const fits = (f: Frame) =>
    f.open &&
    !f.unclearAmount &&
    !record.isUsed(f.id) &&
    (f.recipient ? f.recipient.valid && f.recipient.address === recipient : true) &&
    (f.amount ? sameAmount(f.amount) : true);
  const frame = ledger.frames.find(fits);
  if (!frame) return null;

  const amountTexts = new Set([amount.toString(), canonicalDecimal(formatUnits(amount, decimals)) as string]);
  const recipientTool = frame.recipient ? undefined : record.latestToolWith((t) => t.addresses.has(recipient));
  const amountTool = frame.amount ? undefined : record.latestToolWith((t) => [...amountTexts].some((x) => t.numbers.has(x)));
  if ((!frame.recipient && !recipientTool) || (!frame.amount && !amountTool)) return null;
  if (ctx.purpose === "propose") record.markUsed(frame.id);

  const fromTool = (t: ToolValues): ValueSource => ({ kind: "tool", tool: t.tool, turnId: t.turnId });
  const recipientSource: ValueSource = recipientTool
    ? fromTool(recipientTool)
    : frame.recipient?.contact
      ? { kind: "contact", name: frame.recipient.contact, turnId: frame.turnId }
      : { kind: "user", turnId: frame.turnId, quote: frame.quote };
  const amountSource: ValueSource = amountTool ? fromTool(amountTool) : { kind: "user", turnId: frame.turnId, quote: frame.quote };
  const provenance: FieldProvenance[] = [
    { field: "recipient", sources: [recipientSource], decision: "ok", label: labelFor(recipientSource) },
    { field: "amount", sources: [amountSource], decision: "ok", label: labelFor(amountSource) },
  ];
  return {
    kind: "intent",
    intent,
    recipientSource: n.recipientSource,
    ...(n.recipientName !== undefined ? { recipientName: n.recipientName } : {}),
    provenance,
    confirmations: [],
    claim: frame.id,
  };
}

function labelFor(s: ValueSource): string {
  if (s.kind === "tool") return `From the result of ${s.tool}. You did not type it.`;
  if (s.kind === "contact") return `Your contact ${s.name}, whom you named in the chat`;
  return s.kind === "user" ? `You typed it: "${s.quote}"` : "";
}
