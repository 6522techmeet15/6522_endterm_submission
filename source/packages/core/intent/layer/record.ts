import { parseEther } from "ethers";
import { COMPUTE_AMOUNT_TOOL, decimalsFor, evaluateAmountExpression } from "../../tools/amount-expression.js";
import { CONVERT_USD_TOOL, parseUsdCents } from "../../pricing/eth-usd.js";
import { MAX_INTENT_DOCUMENTS, type IntentDocument, type MessagePart } from "../layer.js";
import { canonicalDecimal, MAX_READ_CHARS } from "./reader.js";

/**
 * What the layer knows about the chat: what the user typed and pasted, per turn, the recent documents'
 * visible text, every address and number other tools returned, and which requested transfers already back
 * a proposal, by the turn that proposed them. Fed only by the trusted page.
 */

export interface StoredMessage {
  readonly turnId: string;
  /** What the user typed (the whole message when the page did not say which parts were pasted). */
  readonly typed: string;
  /** What the user pasted: outside content. */
  readonly pasted: readonly string[];
  /** The whole message in the order it was written, each part typed or pasted (the judge reads it: origin.ts). */
  readonly parts: readonly MessagePart[];
  /** Longer than the reader takes in full: never vouched for. */
  readonly tooLong: boolean;
}

/** Every address and number one successful tool result (not document facts) holds. */
export interface ToolValues {
  readonly turnId: string;
  readonly tool: string;
  /** Lower-case addresses. */
  readonly addresses: ReadonlySet<string>;
  /** Canonical decimals and integers, as written in the result. */
  readonly numbers: ReadonlySet<string>;
}

/** An amount compute_amount worked out: the formula as code read it from the call, and its result. */
export interface Formula {
  /** The turn in which the model called compute_amount. */
  readonly turnId: string;
  /** The formula as the card shows it: "0.0003 × 10". */
  readonly text: string;
  /** Canonical decimal, cut to 18 decimals. */
  readonly value: string;
  /** Every number in the formula, canonical, in the order written. */
  readonly operands: readonly string[];
  /** The unit written next to the numbers ("ETH"), when one was. */
  readonly unit?: string;
}

/** A dollar amount compute_usd_to_eth converted to ETH, at the app's own price: as the trusted page saw its result. */
export interface Conversion {
  /** The turn in which the model called compute_usd_to_eth. */
  readonly turnId: string;
  readonly usdCents: bigint;
  readonly wei: bigint;
  /** As the card and the judge read it: "$50.00 / $3,000.00 per ETH (Local test price feed)". */
  readonly text: string;
}

export class ChatRecord {
  #messages: StoredMessage[] = [];
  #documents: readonly IntentDocument[] = [];
  #tools: ToolValues[] = [];
  #formulas: Formula[] = [];
  #conversions: Conversion[] = [];
  /**
   * Frame ids ("turnId:index") and complex slots that already back a proposal, each with the turns that
   * proposed on them. Forgetting a turn (a blocked turn, its proposals withdrawn) frees what it used.
   */
  #used = new Map<string, Set<string>>();

  addUserMessage(turnId: string, text: string, parts?: readonly MessagePart[]): void {
    const typed = parts ? parts.filter((p) => p.origin === "typed").map((p) => p.text).join("\n") : String(text);
    const pasted = parts ? parts.filter((p) => p.origin === "pasted").map((p) => p.text) : [];
    const tooLong = typed.length > MAX_READ_CHARS || pasted.some((p) => p.length > MAX_READ_CHARS);
    const whole = (parts ?? [{ text: String(text), origin: "typed" as const }]).map((p) => ({ text: p.text.slice(0, MAX_READ_CHARS), origin: p.origin }));
    this.#messages.push({ turnId, typed: typed.slice(0, MAX_READ_CHARS), pasted: pasted.map((p) => p.slice(0, MAX_READ_CHARS)), parts: whole, tooLong });
  }

  addToolResult(turnId: string, tool: string, toolResult: unknown, argumentsJson?: string): void {
    const envelope = toolResult as { ok?: unknown; result?: unknown } | null;
    if (tool === COMPUTE_AMOUNT_TOOL) {
      // Never a plain tool value (those pass without a tick): a formula, worked out again here from the
      // call's own arguments, so what the card shows is what code read, not what any result claims.
      if (envelope?.ok === true) {
        const formula = formulaOf(turnId, argumentsJson);
        if (formula) this.#formulas.push(formula);
      }
      return;
    }
    if (tool === CONVERT_USD_TOOL) {
      // Never a plain tool value either: it counts only for a dollar amount the user typed (usd.ts convertedFor).
      const conversion = envelope?.ok === true ? conversionOf(turnId, envelope.result) : null;
      if (conversion) this.#conversions.push(conversion);
      return;
    }
    if (tool !== "read_document" && envelope?.ok === true) this.#tools.push(collect(turnId, tool, envelope.result));
  }

  forgetTurn(turnId: string): void {
    this.#messages = this.#messages.filter((m) => m.turnId !== turnId);
    this.#tools = this.#tools.filter((t) => t.turnId !== turnId);
    this.#formulas = this.#formulas.filter((f) => f.turnId !== turnId);
    this.#conversions = this.#conversions.filter((c) => c.turnId !== turnId);
    for (const [id, turns] of [...this.#used]) {
      turns.delete(turnId);
      // A frame of the forgotten turn is gone from the ledger; nothing can use it again.
      if (turns.size === 0 || id.startsWith(`${turnId}:`)) this.#used.delete(id);
    }
  }

  reset(): void {
    this.#messages = [];
    this.#documents = [];
    this.#tools = [];
    this.#formulas = [];
    this.#conversions = [];
    this.#used.clear();
  }

  /** Amounts compute_amount worked out this chat, newest first. */
  formulas(): readonly Formula[] {
    return [...this.#formulas].reverse();
  }

  /** Dollar amounts compute_usd_to_eth converted this chat, newest first. */
  conversions(): readonly Conversion[] {
    return [...this.#conversions].reverse();
  }

  /** Where a turn's user message sits in the chat (-1 when it is not there), to order frames and formulas. */
  turnIndex(turnId: string): number {
    return this.#messages.findIndex((m) => m.turnId === turnId);
  }

  messages(): readonly StoredMessage[] {
    return this.#messages;
  }

  /** The user's message of `turnId` as written, typed and pasted parts in order; undefined when none was recorded. */
  messageText(turnId: string): string | undefined {
    return this.#messages.find((m) => m.turnId === turnId)?.parts.map((p) => p.text).join("");
  }

  setDocuments(documents: readonly IntentDocument[]): void {
    this.#documents = documents.slice(0, MAX_INTENT_DOCUMENTS);
  }

  documents(): readonly IntentDocument[] {
    return this.#documents;
  }

  /** The latest tool result that holds the value. */
  latestToolWith(has: (t: ToolValues) => boolean): ToolValues | undefined {
    return this.#tools.filter(has).at(-1);
  }

  isUsed(frameId: string): boolean {
    return this.#used.has(frameId);
  }

  /** No proposal backs this frame (or slot) any more: its proposal was refused by the checks. */
  release(frameId: string): void {
    this.#used.delete(frameId);
  }

  /** Marks a frame (or slot) as backing a proposal made in the current turn: the latest user message. */
  markUsed(frameId: string): void {
    const turnId = this.#messages.at(-1)?.turnId ?? "";
    const turns = this.#used.get(frameId) ?? new Set<string>();
    turns.add(turnId);
    this.#used.set(frameId, turns);
  }
}

/** The formula of a compute_amount call, from its own arguments. Null when they hold no formula code can work out. */
function formulaOf(turnId: string, argumentsJson: string | undefined): Formula | null {
  if (typeof argumentsJson !== "string") return null;
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  const a = typeof args === "object" && args !== null ? (args as { expression?: unknown; for?: unknown }) : {};
  // Cut as the tool cut it (tools/registry.ts), so the formula's result is the amount the model was given.
  const r = evaluateAmountExpression(a.expression, decimalsFor(a.for));
  if (!r.ok) return null;
  return { turnId, text: r.text, value: r.value, operands: r.operands, ...(r.unit !== undefined ? { unit: r.unit } : {}) };
}

/** A compute_usd_to_eth result (tools/registry.ts): its dollars and ETH. Null when it holds neither as code reads them. */
function conversionOf(turnId: string, result: unknown): Conversion | null {
  const r = (typeof result === "object" && result !== null ? result : {}) as Record<string, unknown>;
  const usdCents = typeof r.amountUsd === "string" ? parseUsdCents(r.amountUsd) : null;
  if (usdCents === null || typeof r.amountEth !== "string" || typeof r.rate !== "string" || typeof r.priceFeed !== "string") return null;
  let wei: bigint;
  try {
    wei = parseEther(r.amountEth);
  } catch {
    return null;
  }
  return { turnId, usdCents, wei, text: `$${r.amountUsd} / $${r.rate} per ETH (${r.priceFeed})` };
}

const MAX_NODES = 10_000;
const NUMBER = /^\d+(\.\d+)?$/;

/** Every address and number anywhere in a result. */
function collect(turnId: string, tool: string, result: unknown): ToolValues {
  const addresses = new Set<string>();
  const numbers = new Set<string>();
  const stack: unknown[] = [result];
  for (let seen = 0; stack.length && seen < MAX_NODES; seen++) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (ADDRESS_VALUE.test(v)) addresses.add(v.toLowerCase());
      else if (NUMBER.test(v)) numbers.add(canonicalDecimal(v) as string);
    } else if (typeof v === "number" && Number.isFinite(v) && v >= 0 && NUMBER.test(String(v))) {
      numbers.add(canonicalDecimal(String(v)) as string);
    } else if (typeof v === "object" && v !== null) {
      stack.push(...Object.values(v));
    }
  }
  return { turnId, tool, addresses, numbers };
}

const ADDRESS_VALUE = /^0x[0-9a-fA-F]{40}$/;
