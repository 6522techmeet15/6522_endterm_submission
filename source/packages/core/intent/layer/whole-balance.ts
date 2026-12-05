import { formatUnits } from "ethers";
import { INTERNAL_MESSAGE } from "../../../shared/errors/errors.js";
import type { Address } from "../../wallet/types.js";
import type { BalanceAsset, FieldProvenance, GroundContext, GroundOutcome } from "../layer.js";
import { normalizeTransferProposal } from "../proposal.js";
import { buildLedger, type Ledger } from "./ledger.js";
import { assetOfWord, ETH, type Asset, type Lexicon } from "./lexicon.js";
import { missingReasons, proposalOf, refuse, type AmountOrigin, type Normalized, type Proposal } from "./match.js";
import { excerpt, readMessage } from "./reader.js";
import type { ChatRecord } from "./record.js";

/**
 * "Send all my ETH to Rahul" (#299). The model proposes `wholeBalance: true` in place of an amount, so it never has to
 * read the balance first, and never picks the number. Code alone decides that the user asked for all of it, and which
 * asset, from their typed words (`wholeBalanceRequest`); trusted code reads the balance through the checked reads
 * (`needs_balance`, then `ctx.balance`) and works out the amount. Nothing else can back a whole balance: pasted text,
 * documents, tool results and the assistant's words never count.
 *
 * - First call (no `ctx.balance`): the arguments are checked and the recipient and token resolved as for any proposal;
 *   a proposal no typed request backs is refused before anything is read. Then `needs_balance`.
 * - Second call: the amount is `ctx.balance.amount` (the balance less what waiting payments will spend and, for ETH,
 *   the network fee kept back); nothing left is refused. The recipient is grounded as for any proposal, and the judge
 *   is told the amount is the user's whole balance, so it checks the words too.
 *
 * The amount is a "balance" source, never a typed one: the card says how it was worked out, and a payment with it is
 * never paid automatically (validation/automation.ts).
 */

/* ---------------------------------------------------------------- reading the request */

/**
 * Words that cut a message into clauses ("but" and "except" stay: "all but 0.1 ETH" is not all). A dot ends a clause
 * only before a space or the end: "USDC.e" is one label.
 */
const CLAUSE_BREAK = /[,;:!?\n]+|\.+(?=\s|$)|\b(?:and|then|also)\b/i;

/**
 * Anywhere in the message, not only in the request's clause: anything that makes it no plain request to send all of it
 * now. A negation or retraction ("please do NOT, ever, send…", "…? no wait", "just kidding"), a question, a condition
 * or a what-if ("if rahul asks…", "would you…", "maybe…", "is it safe to…", "explain how to…"), someone else's words
 * (quote marks, "rahul said…"), a number in words ("send Max five eth"), or "everything" that is a list ("everything in
 * the document"). Each of these is asked about, which is the safe side: the user types the request plainly, or picks
 * an amount.
 */
const NOT_PLAIN = new RegExp(
  [
    String.raw`[?"“”«»„]`,
    String.raw`\b(?:not|never|no|nope|nah|don't|dont|do not|cancel|stop|undo|wait|hold on|kidding|joking|joke|jk|lol|lmao|haha|nvm|nevermind|never mind)\b`,
    String.raw`\b(?:if|unless|when|whenever|once|would|should|could|might|maybe|perhaps|probably|hypothetical(?:ly)?|imagine|suppose|pretend|theoretically|explain|how|what|why|where|which|who|is it|safe|risky|ok to|okay to)\b`,
    String.raw`\b(?:said|says|say|told|tells|asked|asks|wants|wanted|wrote|writes|according)\b`,
    String.raw`\b(?:document|invoice|bill|file|pdf|link|attachment|attached|above|below|listed|list)\b`,
    String.raw`\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|quarter|third|tenth|hundredth|thousandth|dozen|couple|few)\b`,
    // "all the eth he needs", "all the usdc you found": someone else's measure, not the balance.
    String.raw`\b(?:he|she|they|you|or|allowed|limit|limits)\b`,
    // A payment for later or one that repeats is never "all of it now" (scheduled and recurring payments have their own tools).
    String.raw`\b(?:tomorrow|tonight|later|every|each|daily|weekly|monthly|yearly|next|after|before|schedule|scheduled)\b`,
    // Any number at all, anywhere in the message ("give up all hope, send rahul 1 eth").
    String.raw`\d`,
    String.raw`n't\b`,
  ].join("|"),
  "i",
);

/** A payment verb, which the whole-balance words must follow in their clause. */
const VERB = /\b(?:send|pay|transfer|move|give|withdraw|sweep|empty|wire)\b/i;

/** Words after the verb that ask for all of it. "the" may come first: "send the max". */
const WHOLE =
  /^(?:\S+\s+)?(?:the\s+)?(?:all|everything|max|maximum)(?=\s|$)|^(?:\S+\s+)?(?:my|the)\s+(?:whole|entire|full|total)\s+(?:\S+\s+)?(?:balance|funds|holdings|wallet)\b/i;

/**
 * Anything that makes it less than all, or not a request: a negation, a part, a number, or what the user owes
 * ("pay Rahul everything I owe him" is a debt, not the balance).
 */
const NOT_ALL =
  /\b(?:not|never|no|don'?t|do not|without|minus|less|leave|leaving|keep|keeping|half|some|part|portion|percent|except|but|save|other than|owe|owed|owing|i|we|that|which)\b|n't\b|%|\d/i;

/** The thing asked for, when it is written after the whole-balance words: "all my X", "all of the X", "my whole X balance". */
const OBJECT = [
  /\b(?:all|everything|max|maximum)\s+(?:of\s+)?(?:my|the|your)\s+([\p{L}\p{N}]+)/iu,
  /\b(?:my|the)\s+(?:whole|entire|full|total)\s+([\p{L}\p{N}]+)\s+(?:balance|funds|holdings|wallet)\b/iu,
];

/** Words that name no asset of their own ("all my money"): the clause's asset, or ETH, as a bare number means ETH. */
const GENERIC = new Set(["balance", "funds", "fund", "money", "holdings", "wallet", "account", "crypto", "coins", "cash", "savings", "whole", "entire", "full", "total"]);

export interface WholeBalanceRequest {
  /** The one asset the clause asks for all of. */
  readonly asset: Asset;
}

/**
 * Whether a message the user typed asks to send their whole balance, and of which asset. Code only, in English;
 * anything else is asked about, which is the safe side.
 *
 * The words must be the object of a payment in one clause: "send all my ETH to Rahul", "send everything to Rahul",
 * "send the max to Rahul", "transfer my whole balance to Rahul". Never a word anywhere in the message ("Hi all! pay
 * Rahul", "thanks for all your help", "the full concert ticket"), and never under a negation or a part ("not all of
 * it", "all but 0.1", "half of everything").
 *
 * The asset is the one the clause names ("all my USDC"); a clause that names none ("send everything", "all my money")
 * means ETH, as a bare number does. A clause that names two, or names a thing that is no asset on the app's list ("all
 * my PEPE"), is asked about: it is never read as ETH.
 */
export function wholeBalanceRequest(written: string, lex: Lexicon): WholeBalanceRequest | null {
  // Curly apostrophes (the iOS and macOS default) read as straight ones: "don’t" is "don't".
  const typed = written.normalize("NFKC").replace(/[\u2018\u2019\u02BC\uFF07]/g, "'");
  if (NOT_PLAIN.test(typed.replace(/0x[0-9a-fA-F]{40}/g, " "))) return null;
  let found: WholeBalanceRequest | null = null;
  for (const clause of typed.split(CLAUSE_BREAK)) {
    const verb = VERB.exec(clause);
    if (!verb) continue;
    const rest = clause.slice(verb.index + verb[0].length).trim();
    // An address in the clause is the recipient (or a token), not a number that makes it less than all.
    if (!WHOLE.test(rest) || NOT_ALL.test(clause.replace(/0x[0-9a-fA-F]{40}/g, " "))) continue;
    const assets = uniqueAssets(clause, lex);
    if (assets.length > 1) return null;
    if (assets.length === 0 && namesUnknownThing(clause, lex)) return null;
    const asset = assets[0] ?? ETH;
    // Two clauses asking for all of different assets: asked about.
    if (found && !sameAsset(found.asset, asset)) return null;
    found = { asset };
  }
  return found;
}

export function sameAsset(a: Asset, b: Asset): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "token" && b.kind === "token") return a.label === b.label;
  if (a.kind === "tokenAddress" && b.kind === "tokenAddress") return a.address === b.address;
  if (a.kind === "other" && b.kind === "other") return a.word === b.word;
  return true;
}

function uniqueAssets(clause: string, lex: Lexicon): Asset[] {
  const out: Asset[] = [];
  // A label may hold a dot ("USDC.e"): read whole, so it is never another listed label ("USDC").
  for (const word of clause.match(/0x[0-9a-fA-F]{40}|[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)*/gu) ?? []) {
    const lower = word.toLowerCase();
    const asset: Asset | null = lex.tokenAddresses.has(lower) ? { kind: "tokenAddress", address: lower } : assetOfWord(word, lex);
    if (asset && !out.some((a) => sameAsset(a, asset))) out.push(asset);
  }
  return out;
}

/** "all my PEPE": the clause names a thing after the whole-balance words that is neither an asset nor a generic word. */
function namesUnknownThing(clause: string, lex: Lexicon): boolean {
  return OBJECT.some((re) => {
    const word = re.exec(clause)?.[1]?.toLowerCase();
    return word !== undefined && !GENERIC.has(word) && assetOfWord(word, lex) === null;
  });
}

/* ---------------------------------------------------------------- grounding a proposal */

/** True when the arguments ask for the whole balance (they carry `wholeBalance`). */
export function asksForWholeBalance(args: unknown): boolean {
  return typeof args === "object" && args !== null && !Array.isArray(args) && Object.hasOwn(args, "wholeBalance");
}

const invalid = (message: string): GroundOutcome => ({ kind: "invalid", code: "INVALID_ARGUMENTS", message, details: [] });
const internal: GroundOutcome = { kind: "invalid", code: "INTERNAL", message: INTERNAL_MESSAGE, details: [] };

/** The typed message whose request backs a whole balance of this asset: its turn and a short quote. */
interface BackingRequest {
  readonly turnId: string;
  readonly quote: string;
}

/**
 * How many of the user's latest messages the request may be in: "send all my ETH to Rahul", then a short answer to a
 * question ("the first one", "yes"). Never an old request: one made long ago is not this one.
 */
const MAX_MESSAGES_BACK = 3;

/** A contact named like the whole-balance words ("Max", "All Star"): "send Max …" is never read as "send the max". */
const WHOLE_WORD_NAME = /\b(?:all|everything|max|maximum|whole|entire|full|total)\b/i;

/**
 * A proposal with `wholeBalance`. `via` grounds the recipient as for any proposal (intent-v13's value-origin step),
 * with the amount's origin already settled here.
 */
export function groundWholeBalance(
  args: unknown,
  ctx: GroundContext,
  record: ChatRecord,
  lex: Lexicon,
  via: (n: Normalized, p: Proposal, ledger: Ledger, amount: AmountOrigin) => GroundOutcome,
): GroundOutcome {
  const { wholeBalance, ...rest } = args as Record<string, unknown>;
  if (wholeBalance !== true) return invalid("wholeBalance must be true, with no amount. Omit it to give an amount.");
  for (const other of ["amountEth", "amountWei", "amount", "amountUsd"] as const) {
    if (rest[other] !== undefined) return invalid(`Give wholeBalance or ${other}, not both. For the user's whole balance give only wholeBalance: true.`);
  }
  // The arguments with a stand-in amount: checked, and their recipient and token resolved, as for any proposal, so
  // nothing is read from the chain for malformed input. The stand-in never reaches a card.
  const tokenText = typeof rest.token === "string" ? rest.token.trim().toUpperCase() : undefined;
  const eth = rest.token === undefined || tokenText === "ETH" || tokenText === ctx.nativeSymbol?.toUpperCase();
  const noToken = Object.fromEntries(Object.entries(rest).filter(([k]) => k !== "token"));
  const shaped = eth ? { ...noToken, amountWei: "1" } : { ...rest, amount: "1" };
  const first = normalizeTransferProposal(shaped, ctx);
  if (first.kind === "invalid" || first.kind === "needs_token") return first;
  if (first.kind === "clarification") {
    return { kind: "clarification", missing: first.missing, questions: first.questions, reasons: missingReasons(args, first.missing, ctx) };
  }
  const asset: BalanceAsset = first.intent.kind === "native_transfer" ? { kind: "eth" } : { kind: "token", address: first.intent.token as Address };
  const name = assetName(asset, ctx);
  const recipient = first.intent.recipient.toLowerCase();
  const backing = backingRequest(asset, recipient, ctx, record, lex);
  if (backing === "used") {
    return refuse([[
      "amount",
      "NOT_CHOSEN_BY_USER",
      `A card for all of the user's ${name} was already made from this request. Do not propose it again; if the user wants to send all of it again, they type the request again.`,
      `Not proposed: a payment of all of your ${name} was already made from this message. To send all of it again, ask again.`,
    ]]);
  }
  if (!backing) {
    return refuse([[
      "amount",
      "NOT_CHOSEN_BY_USER",
      `ETHPS could not read the user's latest messages as a plain request to send all of their ${name} to this recipient. Ask the user how much to send; never propose their whole balance unless they plainly ask for all of it.`,
      `Not proposed: ETHPS could not read your latest message as a plain request to send all of your ${name} to this recipient. Say how much to send, or write it as "send all my ${name} to" and the name.`,
    ]]);
  }
  if (!ctx.balance) {
    // The recipient is checked as for any proposal before anything is read: a recipient the user never gave costs no
    // read, and learns nothing about the balance.
    const stub = proposalOf(first.intent, ctx.token);
    if (!stub) return internal;
    const shownStub: Proposal = { ...stub, text: `all of your ${name}` };
    const stand: FieldProvenance = { field: "amount", sources: [{ kind: "balance", turnId: backing.turnId, quote: backing.quote }], decision: "ok", label: "" };
    const pre = via(first, shownStub, buildLedger(record.messages(), lex), { amount: stand, worked: null, turns: [backing.turnId] });
    if (pre.kind !== "intent") return pre;
    return { kind: "needs_balance", asset, recipient: first.intent.recipient as Address };
  }

  // The read must be of this asset; anything else is a bug.
  const read = ctx.balance;
  if (read.asset.kind !== asset.kind || (read.asset.kind === "token" && asset.kind === "token" && read.asset.address.toLowerCase() !== asset.address.toLowerCase())) return internal;
  const decimals = asset.kind === "eth" ? 18 : ctx.token?.decimals;
  if (decimals === undefined) return internal;
  const shown = (v: bigint) => `${formatUnits(v, decimals)} ${name}`;
  if (read.amount <= 0n) {
    const why = asset.kind === "eth"
      ? `Not proposed: your balance is ${shown(read.balance)}, and after ${read.pending > 0n ? "the payments still waiting and " : ""}the network fee nothing would be left to send.`
      : `Not proposed: your balance is ${shown(read.balance)}${read.pending > 0n ? `, and payments still waiting will spend ${shown(read.pending)}` : ""}, so nothing is left to send.`;
    return refuse([["amount", "NOT_CHOSEN_BY_USER", `There is nothing left to send: ${why.slice("Not proposed: ".length)} Tell the user.`, why]]);
  }

  const concrete = asset.kind === "eth" ? { ...shaped, amountWei: read.amount.toString() } : { ...shaped, amount: formatUnits(read.amount, decimals) };
  const n = normalizeTransferProposal(concrete, ctx);
  if (n.kind !== "intent") return internal;
  const p0 = proposalOf(n.intent, ctx.token);
  // The amount on the card is exactly the one worked out from the read; anything else is a bug.
  if (!p0 || p0.base !== read.amount) return internal;
  const p: Proposal = { ...p0, text: `${p0.text} (all of your ${name}${asset.kind === "eth" ? ", less the network fee" : ""})` };

  const label =
    `All of your ${name}, as you asked: "${backing.quote}". ETHPS read your balance (${shown(read.balance)})` +
    (read.pending > 0n ? `, less ${shown(read.pending)} that your other payments still waiting will spend` : "") +
    (asset.kind === "eth" ? `, and kept up to ${shown(read.feeReserve)} for the network fee; what the fee does not use stays in your account.` : ".");
  const amount: FieldProvenance = { field: "amount", sources: [{ kind: "balance", turnId: backing.turnId, quote: backing.quote }], decision: "ok", label };
  return via(n, p, buildLedger(record.messages(), lex), { amount, worked: null, turns: [backing.turnId] });
}

/**
 * The user's request for all of exactly this asset, to exactly this recipient, in one of their latest messages with
 * nothing after it that asks, changes or cancels anything; "used" when a card for all of it was already made from it
 * (`GroundContext.wholeBalanceUsed`: one request backs one such payment, so a model cannot sweep funds that arrive
 * later with the same old words). Only typed words: pasted text and documents are someone else's, and the
 * assistant's words and tool results are not the user's.
 */
function backingRequest(asset: BalanceAsset, recipient: string, ctx: GroundContext, record: ChatRecord, lex: Lexicon): BackingRequest | "used" | null {
  const messages = record.messages();
  for (let i = messages.length - 1; i >= 0 && i >= messages.length - MAX_MESSAGES_BACK; i--) {
    const m = messages[i] as (typeof messages)[number];
    if (m.tooLong) return null;
    const reading = readMessage(m.typed, lex);
    const request = wholeBalanceRequest(m.typed, lex);
    if (request) {
      const plain =
        requestIsFor(request.asset, asset, ctx) &&
        reading.hasRequest && !reading.question && reading.signals.size === 0 && reading.amounts.length === 0 && reading.unclear.length === 0 &&
        // Every recipient it names is this one, and it names this one: never another payee's request.
        reading.recipients.length > 0 && reading.recipients.every((r) => r.address === recipient) &&
        !reading.recipients.some((r) => r.contact !== undefined && WHOLE_WORD_NAME.test(r.contact));
      if (!plain) return null;
      return ctx.wholeBalanceUsed?.(m.turnId) ? "used" : { turnId: m.turnId, quote: excerpt(m.typed, 140) };
    }
    // A later message that asks for a payment, asks a question, changes or cancels something, or holds pasted text
    // ends the search: the request before it is not the user's latest word.
    if (reading.hasRequest || reading.question || reading.signals.size > 0 || m.pasted.length > 0) return null;
  }
  return null;
}

/** Whether the asset the user named is the proposal's: ETH, a listed token by its label, or a token by the address typed. */
function requestIsFor(named: Asset, asset: BalanceAsset, ctx: GroundContext): boolean {
  if (asset.kind === "eth") return named.kind === "eth";
  const token = ctx.token;
  if (!token || token.address.toLowerCase() !== asset.address.toLowerCase()) return false;
  if (named.kind === "token") return token.listed && token.label !== undefined && token.label.toLowerCase() === named.label;
  if (named.kind === "tokenAddress") return named.address === asset.address.toLowerCase();
  return false;
}

/** The asset as the card names it: ETH, a listed token's own label, or "of the token" for an unlisted one. */
function assetName(asset: BalanceAsset, ctx: GroundContext): string {
  if (asset.kind === "eth") return "ETH";
  return ctx.token?.listed && ctx.token.label ? ctx.token.label : "this token";
}
