import type { ClarificationChoice, GroundContext, IntentLayer, SwapToGround } from "../layer.js";
import { groundTransfer } from "./ground.js";
import { buildLedger } from "./ledger.js";
import { buildLexicon, type Lexicon } from "./lexicon.js";
import { unclearAmountChoices } from "./match.js";
import { groundTransferV13 } from "./origin.js";
import { groundSwapV13 } from "./swap.js";
import { readDocumentValues, readMessage } from "./reader.js";
import { ChatRecord } from "./record.js";

/**
 * intent-v12, the older layer, replaced by intent-v13: the page no longer uses it; tests still build on it.
 * It runs no model: code reads what the user asked, pays dollar amounts
 * in ETH, takes ENS names as recipients, counts values from tool results as chosen, and checks amounts
 * worked out with compute_amount against the formula (intent-v12, formula.ts). See ground.ts.
 * Swaps have one grounding, intent-v13's (swap.ts).
 * `version` is stored with saved proposals (`intentLayerVersion`).
 */
export function createIntentLayerV12(): IntentLayer {
  return chatLayer("intent-v12", groundTransfer);
}

/**
 * intent-v13 (origin.ts): value origin plus a judge for whether the user asked. The layer the page uses (outside MCP
 * mode); when the judge cannot run (the chat server down) every payment is asked about with buttons.
 */
export function createIntentLayerV13(): IntentLayer {
  return chatLayer("intent-v13", groundTransferV13, { outsideSourced: true });
}

/** What both versions share: one chat's record, read with the ENS names looked up in it; only the transfer grounding differs. */
function chatLayer(
  version: string,
  ground: (args: unknown, ctx: GroundContext, record: ChatRecord, lex: Lexicon) => ReturnType<IntentLayer["groundTransfer"]>,
  options: { readonly outsideSourced?: boolean } = {},
): IntentLayer {
  const record = new ChatRecord();
  // ENS names looked up in this chat, normalised → lower-case address. Kept so every later check reads
  // the user's messages with the same names; forgotten with the chat.
  const ensNames = new Map<string, string>();
  // The lexicon of the last transfer check, for requestsIn: it reads the messages the same way.
  let lastLex: Lexicon | null = null;
  return {
    version,
    observeUserMessage: (turnId, text, parts) => record.addUserMessage(turnId, text, parts),
    observeToolResult: (turnId, tool, toolResult, argumentsJson) => record.addToolResult(turnId, tool, toolResult, argumentsJson),
    setDocuments: (documents) => record.setDocuments(documents),
    forgetTurn: (turnId) => record.forgetTurn(turnId),
    reset: () => {
      record.reset();
      ensNames.clear();
    },
    groundTransfer: (args, ctx) => {
      if (ctx.ens) ensNames.set(ctx.ens.name, ctx.ens.address.toLowerCase());
      lastLex = buildLexicon(ctx, ensNames);
      return ground(args, ctx, record, lastLex);
    },
    groundSwap: (swap, ctx) => groundSwapV13(swap, ctx, record, buildLexicon(ctx, ensNames, swapTokens(swap))),
    release: (claim) => record.release(claim),
    latestUserTurn: () => record.messages().at(-1)?.turnId,
    userMessageText: (turnId) => record.messageText(turnId),
    markUsed: (claim) => record.markUsed(claim),
    requestsIn: (turnId) => (lastLex === null ? 0 : buildLedger(record.messages(), lastLex).frames.filter((f) => f.open && f.turnId === turnId).length),
    ...(options.outsideSourced ? { outsideSourced: (text: string, ctx: Pick<GroundContext, "addressBook" | "nativeSymbol" | "assetLabels">) => outsideSourced(text, record, buildLexicon(ctx, ensNames)) } : {}),
  };
}

/** The token contracts of a swap's two sides: the user may name either by its address. */
const swapTokens = (s: SwapToGround): string[] => [s.pay, s.receive].flatMap((x) => (x.kind === "token" ? [x.address] : []));

/** An address or amount in `text` that pasted text or a shared document of the chat also has (IntentLayer.outsideSourced). */
function outsideSourced(text: string, record: ChatRecord, lex: Lexicon): boolean {
  const reading = readMessage(text, lex);
  const pasted = buildLedger(record.messages(), lex).pasted.map((t) => t.reading);
  const sameNumber = (a: string, b: string) => Number(a) === Number(b);
  if (reading.recipients.some((r) => pasted.some((p) => p.recipients.some((q) => q.address === r.address))) ||
      reading.amounts.some((a) => pasted.some((p) => p.amounts.some((q) => sameNumber(q.decimal, a.decimal))))) return true;
  if (!reading.recipients.length && !reading.amounts.length) return false;
  return record.documents().some(({ pages }) => pages.some(({ text: pageText }) => {
    const values = readDocumentValues(pageText, lex);
    return reading.recipients.some((r) => values.addresses.has(r.address)) ||
      reading.amounts.some((a) => values.amounts.some((q) => sameNumber(q.decimal, a.decimal)));
  }));
}

/**
 * The amounts a payment request writes in a form with more than one reading ("0,001": 0.001 or 1), each with its answer
 * buttons, read as the intent layer reads the message. The page asks about them before any model runs.
 */
export function unclearAmountQuestions(text: string, ctx: Pick<GroundContext, "addressBook" | "nativeSymbol" | "assetLabels">): { raw: string; choices: ClarificationChoice[] }[] {
  const reading = readMessage(text, buildLexicon(ctx));
  // A question or a remark is not asked about: the checks ask once a payment is proposed from it. A swap has no
  // payment words: one is read from its shape instead (not a question, two different known assets named, as in
  // "sawp 0,0011eth for usdc"), so it is asked about before any model runs, as a payment is.
  const assets = new Set(reading.assetsNamed.flatMap((a) => (a.kind === "eth" ? ["eth"] : a.kind === "token" ? [a.label] : a.kind === "tokenAddress" ? [a.address] : [])));
  const swapShaped = !reading.question && assets.size >= 2;
  if (!reading.hasRequest && !swapShaped) return [];
  return reading.unclear.map((u) => ({ raw: u.raw, choices: unclearAmountChoices(u) })).filter((q) => q.choices.length > 1);
}
