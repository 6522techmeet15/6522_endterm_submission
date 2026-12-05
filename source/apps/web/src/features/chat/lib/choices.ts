import { RECORDS } from "../../../lib/config.js";

/**
 * Answer buttons for a question the intent layer asked (e.g. "0,055": 0.055 or 55 ETH, or a contact name
 * with typos). Choices come from the registry's tool result, never from the model's reply; a click sends
 * `reply` as the user's message.
 */
export interface ReplyChoice {
  readonly label: string;
  readonly reply: string;
  /** The intent layer marked it as going ahead with the payment (the Send button): the page may propose it then. */
  readonly proceed?: true;
}

const TRANSFER_TOOLS = new Set(["check_transfer", "propose_transfer"]);
/** Tools the intent layer checks (intent-v13): a swap asks, and is answered, exactly as a transfer is. */
const INTENT_TOOLS = new Set([...TRANSFER_TOOLS, "check_swap", "propose_swap"]);
const SWAP_TOOLS = new Set(["check_swap", "propose_swap"]);
/** The proposal tools the page may call again itself with the user's answers put in (reproposal). */
const REPROPOSED_TOOLS = new Set(["propose_transfer", "propose_swap"]);

/** Whether a tool result's question is about a swap (its rows say "swap", not "send"). */
export const isSwapTool = (toolName: string): boolean => SWAP_TOOLS.has(toolName);
/** Whether the page may propose this tool's call again with the user's answers (QuestionRow.call). */
export const isReproposedTool = (toolName: string): boolean => REPROPOSED_TOOLS.has(toolName);
const CONTACT_TOOLS = new Set([...TRANSFER_TOOLS, "resolve_recipient"]);
const MAX_CHOICES = 4;
/** An amount and its unit ("0.055 ETH", "0.5 of 0x…"): short, and nothing that could pass for an instruction. */
const SAFE_TEXT = /^[0-9A-Za-z.…]{1,42}(?: [0-9A-Za-z.…]{1,42}){0,3}$/;
/** A saved contact name: the address book's own rule (ASCII letters, digits, spaces, . ' _ -). */
const CONTACT_NAME = new RegExp(RECORDS.contact.namePattern);

/**
 * intent-v13's "send it or not" buttons (code NOT_ASKED): the payment the layer wrote from the proposal's values.
 * Letters, digits and the marks of amounts, names, addresses and ENS names only: nothing that reads as an instruction.
 */
const SEND_TEXT = /^[0-9A-Za-z.…$(),'_ -]{1,120}$/;

/** An amount button's message naming the form the user wrote: "By 0,001235 I meant 0.001235 ETH". */
const CLARIFIED_TEXT = /^By \d[\d.,]{0,30} I meant [0-9A-Za-z.…]{1,42}(?: [0-9A-Za-z.…]{1,42}){0,3}$/;

/** The amount choices in one tool result, or none. Anything malformed or unexpected is ignored. */
export function choicesFrom(toolName: string, toolResult: unknown): ReplyChoice[] {
  return reasonChoices(INTENT_TOOLS, "AMOUNT_UNCLEAR", (text) => SAFE_TEXT.test(text) || CLARIFIED_TEXT.test(text), toolName, toolResult);
}

/** intent-v13's "send it or not" (or "swap it or not") buttons (NOT_ASKED), shown under their own question. */
export function sendChoicesFrom(toolName: string, toolResult: unknown): ReplyChoice[] {
  return reasonChoices(INTENT_TOOLS, "NOT_ASKED", (text) => SEND_TEXT.test(text), toolName, toolResult);
}

/**
 * Why the intent layer asked, or did not propose, in one transfer or swap tool result: its code-written `why`, for
 * the user (ClarificationReason.why). Null when it gave none. Plain text, at most 400 characters.
 */
export function reasonWhyFrom(toolName: string, toolResult: unknown): string | null {
  if (!INTENT_TOOLS.has(toolName) || typeof toolResult !== "object" || toolResult === null) return null;
  const { ok, result } = toolResult as { ok?: unknown; result?: unknown };
  if (ok !== true || typeof result !== "object" || result === null) return null;
  const { status, reasons } = result as { status?: unknown; reasons?: unknown };
  if (status !== "needs_clarification" || !Array.isArray(reasons)) return null;
  for (const reason of reasons) {
    const why = typeof reason === "object" && reason !== null ? (reason as { why?: unknown }).why : undefined;
    if (typeof why === "string" && why.length > 0 && why.length <= 400) return why;
  }
  return null;
}

/** Tools that take a token symbol the user wrote. */
const TOKEN_TOOLS = new Set([...TRANSFER_TOOLS, "get_balances"]);
const TOKEN_SYMBOL = /^[A-Za-z][A-Za-z0-9.]{0,19}$/;

/**
 * "Did you mean" buttons for a token symbol not on the app's list ("usdcc"): the closest listed symbols, from the
 * trusted page's own list (never the model's words). A click sends the symbol as the user's message, so the token is
 * then named in the chat. Only when the call did not succeed (the tool refused it or asked).
 *
 * ETH is not on the token list but is no unknown token: "ETH" or the network's own symbol means ETH here as it does in
 * the proposal (intent/proposal.ts), so it gets no buttons. A hosted model's call carries `token: "ETH"` once the
 * server has put its amount back (#588), and a contact question then came with a "which token" row.
 */
export function tokenChoicesFrom(toolName: string, argsJson: string, toolResult: unknown, tokens: { resolve(v: string): { status: string }; suggest(v: string): string[] } | null, nativeSymbol?: string): ReplyChoice[] {
  if (!tokens || !TOKEN_TOOLS.has(toolName)) return [];
  let token: unknown;
  try {
    token = (JSON.parse(argsJson) as { token?: unknown }).token;
  } catch {
    return [];
  }
  if (typeof token !== "string") return [];
  const named = token.trim().toUpperCase();
  if (named === "ETH" || (nativeSymbol !== undefined && named === nativeSymbol.toUpperCase())) return [];
  if (tokens.resolve(token).status !== "unknown_symbol") return [];
  const r = toolResult as { ok?: unknown; result?: { status?: unknown } } | null;
  const settled = r?.ok === true && r.result?.status !== "needs_clarification" && r.result?.status !== "invalid";
  if (settled) return [];
  return tokens
    .suggest(token)
    .filter((s) => TOKEN_SYMBOL.test(s))
    .slice(0, MAX_CHOICES)
    .map((s) => ({ label: s, reply: s }));
}

/**
 * A swap that names no asset to pay with ("buy 1 ETH"): the assets the wallet holds, as the swap checks listed them
 * (never the model's words). A click sends the symbol as the user's message, so the asset is then named in the chat.
 */
export function payChoicesFrom(toolName: string, toolResult: unknown): ReplyChoice[] {
  if (!SWAP_TOOLS.has(toolName) || typeof toolResult !== "object" || toolResult === null) return [];
  const { ok, result } = toolResult as { ok?: unknown; result?: unknown };
  if (ok !== true || typeof result !== "object" || result === null) return [];
  const { status, reasons } = result as { status?: unknown; reasons?: unknown };
  if (status !== "needs_clarification" || !Array.isArray(reasons)) return [];
  const out: ReplyChoice[] = [];
  for (const r of reasons as { field?: unknown; choices?: unknown }[]) {
    if (r?.field !== "pay" || !Array.isArray(r.choices)) continue;
    for (const c of r.choices as { label?: unknown; reply?: unknown }[]) {
      if (typeof c?.reply !== "string" || c.label !== c.reply || !TOKEN_SYMBOL.test(c.reply)) continue;
      if (!out.some((o) => o.reply === c.reply)) out.push({ label: c.reply, reply: c.reply });
    }
  }
  return out.slice(0, MAX_CHOICES);
}

/** "Did you mean" buttons for a contact name with no exact match: similar names from the address book. */
export function contactChoicesFrom(toolName: string, toolResult: unknown): ReplyChoice[] {
  return reasonChoices(CONTACT_TOOLS, "UNKNOWN_CONTACT", (text) => text.length <= 64 && CONTACT_NAME.test(text), toolName, toolResult);
}

function reasonChoices(tools: ReadonlySet<string>, wanted: string, ok: (text: string) => boolean, toolName: string, toolResult: unknown): ReplyChoice[] {
  if (!tools.has(toolName) || typeof toolResult !== "object" || toolResult === null) return [];
  const { ok: succeeded, result } = toolResult as { ok?: unknown; result?: unknown };
  if (succeeded !== true || typeof result !== "object" || result === null) return [];
  const { status, reasons } = result as { status?: unknown; reasons?: unknown };
  if (status !== "needs_clarification" || !Array.isArray(reasons)) return [];
  const out: ReplyChoice[] = [];
  for (const reason of reasons) {
    if (typeof reason !== "object" || reason === null) continue;
    const { code, choices } = reason as { code?: unknown; choices?: unknown };
    if (code !== wanted || !Array.isArray(choices)) continue;
    for (const choice of choices) {
      if (typeof choice !== "object" || choice === null) continue;
      const { label, reply, proceed } = choice as { label?: unknown; reply?: unknown; proceed?: unknown };
      if (typeof label !== "string" || typeof reply !== "string" || !ok(label) || !ok(reply)) continue;
      if (!out.some((c) => c.reply === reply)) out.push({ label, reply, ...(proceed === true ? { proceed: true as const } : {}) });
    }
  }
  return out.slice(0, MAX_CHOICES);
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ETH_AMOUNT = /^(\d{1,12}(?:\.\d{1,18})?)(?:\s*ETH)?$/i;
/** The only reply a document choice may send: an ETH amount and a full address, nothing else. */
const DOCUMENT_REPLY = /^Pay \d{1,12}(?:\.\d{1,18})? ETH to 0x[0-9a-fA-F]{40}$/;

interface FactsResult {
  needsUserChoice?: unknown;
  candidates?: unknown;
  fields?: unknown;
  dropped?: unknown;
}

/** The facts of a successful read_document result, or null. */
function factsOf(toolName: string, toolResult: unknown): FactsResult | null {
  if (toolName !== "read_document" || typeof toolResult !== "object" || toolResult === null) return null;
  const { ok, result } = toolResult as { ok?: unknown; result?: unknown };
  if (ok !== true || typeof result !== "object" || result === null) return null;
  return result as FactsResult;
}

function valuesNamed(list: unknown, name: string): string[] {
  return (Array.isArray(list) ? list : [])
    .filter((c): c is { name: string; value: string } => typeof c === "object" && c !== null && (c as { name?: unknown }).name === name && typeof (c as { value?: unknown }).value === "string")
    .map((c) => c.value.trim());
}

/** Plain ETH amounts, or null if any is a token, has a decimal comma, or the document uses another currency. */
function ethAmounts(raw: readonly string[], fields: unknown): string[] | null {
  if (valuesNamed(fields, "currency").some((c) => c.toUpperCase() !== "ETH")) return null;
  const amounts: string[] = [];
  for (const value of raw) {
    const m = ETH_AMOUNT.exec(value);
    if (!m) return null;
    if (!amounts.includes(m[1]!)) amounts.push(m[1]!);
  }
  return amounts;
}

type Source = { check?: unknown };
type Valued = { name?: unknown; value?: unknown; payee_address?: unknown; amount?: unknown; source?: Source };

function valuedEntries(r: FactsResult & { lines?: unknown }): Valued[] {
  return [r.fields, r.candidates, r.lines].flatMap((list) => (Array.isArray(list) ? list : []).filter((e): e is Valued => typeof e === "object" && e !== null));
}

/** Whether the reader could not confirm one of these values against what the document shows: the user checks it by eye. */
function byEye(r: FactsResult, values: readonly string[]): boolean {
  return valuedEntries(r).some(
    (e) => e.source?.check === "check_by_eye" && [e.value, e.payee_address, e.amount].some((v) => typeof v === "string" && values.includes(v.trim())),
  );
}

function paymentChoice(amount: string, address: string, checkByEye = false): ReplyChoice | null {
  const reply = `Pay ${amount} ETH to ${address}`;
  const label = `${amount} ETH → ${address.slice(0, 6)}…${address.slice(-4)}${checkByEye ? " · check by eye" : ""}`;
  return DOCUMENT_REPLY.test(reply) ? { label, reply } : null;
}

/**
 * Payment buttons for a document with several payees or totals, from the reader's code-checked
 * candidates, never the model's reply. Every pairing is offered; above MAX_CHOICES none are. ETH only.
 */
export function documentChoicesFrom(toolName: string, toolResult: unknown): ReplyChoice[] {
  const r = factsOf(toolName, toolResult);
  if (!r || r.needsUserChoice !== true) return [];
  const pick = (name: string) => {
    const fromCandidates = valuesNamed(r.candidates, name);
    return fromCandidates.length ? fromCandidates : valuesNamed(r.fields, name);
  };
  const addresses = [...new Set(pick("payee_address").filter((a) => ADDRESS.test(a)))];
  const amounts = ethAmounts(pick("amount"), r.fields);
  if (!amounts || !addresses.length || !amounts.length || addresses.length * amounts.length > MAX_CHOICES) return [];
  const out: ReplyChoice[] = [];
  for (const address of addresses) {
    for (const amount of amounts) {
      const choice = paymentChoice(amount, address, byEye(r, [amount, address]));
      if (choice) out.push(choice);
    }
  }
  return out;
}

/**
 * One Pay button for a document with exactly one payee and one ETH total, from the reader's fields, so a
 * clean invoice reaches a card even when a small model forgets propose_transfer.
 */
export function singleDocumentPaymentFrom(toolName: string, toolResult: unknown): ReplyChoice[] {
  const r = factsOf(toolName, toolResult);
  if (!r || r.needsUserChoice === true) return [];
  const addresses = [...new Set(valuesNamed(r.fields, "payee_address"))];
  const amounts = ethAmounts(valuesNamed(r.fields, "amount"), r.fields);
  if (addresses.length !== 1 || !ADDRESS.test(addresses[0]!) || amounts?.length !== 1) return [];
  const choice = paymentChoice(amounts[0]!, addresses[0]!, byEye(r, [amounts[0]!, addresses[0]!]));
  return choice ? [choice] : [];
}

/**
 * One Pay button for a document that names its payee but gives no address, when that name is exactly one
 * saved contact: the button pays the contact's saved address, never anything from the page,
 * and the user's click is what chooses the recipient. No match, several matches, an address on the page,
 * several payees or amounts, or a currency other than ETH: no button.
 */
export function contactDocumentPaymentFrom(toolName: string, toolResult: unknown, contacts: readonly { readonly name: string; readonly address: string }[]): ReplyChoice[] {
  const r = factsOf(toolName, toolResult);
  if (!r || r.needsUserChoice === true || valuesNamed(r.fields, "payee_address").length) return [];
  const names = [...new Set(valuesNamed(r.fields, "payee_name").map((n) => n.replace(/\s+/g, " ").toLowerCase()))];
  const amounts = ethAmounts(valuesNamed(r.fields, "amount"), r.fields);
  if (names.length !== 1 || amounts?.length !== 1) return [];
  const matches = contacts.filter((c) => c.name.trim().replace(/\s+/g, " ").toLowerCase() === names[0]);
  if (matches.length !== 1 || !CONTACT_NAME.test(matches[0]!.name)) return [];
  const choice = paymentChoice(amounts[0]!, matches[0]!.address);
  return choice ? [{ label: `Pay ${amounts[0]} ETH to ${matches[0]!.name} (your contact)`, reply: choice.reply }] : [];
}

/** The transfer a document-choice reply stands for, or null for anything else. */
export function documentReplyTransfer(reply: string): { action: "transfer_eth"; recipient: string; amountEth: string } | null {
  if (!DOCUMENT_REPLY.test(reply)) return null;
  const [, amountEth, recipient] = /^Pay (\S+) ETH to (\S+)$/.exec(reply)!;
  return { action: "transfer_eth", recipient: recipient!, amountEth: amountEth! };
}

/** A typed payment in exactly this form: "pay 0.80 ETH to 0x…", optional unit and full stop, nothing else. */
const TYPED_PAYMENT = /^\s*pay\s+(\d{1,12}(?:\.\d{1,18})?)(?:\s*ETH)?\s+to\s+(0x[0-9a-fA-F]{40})\s*\.?\s*$/i;

/**
 * A message that is nothing but an exact payment: the page proposes it itself, so a small model cannot
 * stall it. It still goes through the registry, every check and the user's approval.
 */
export function typedPaymentTransfer(text: string): { action: "transfer_eth"; recipient: string; amountEth: string } | null {
  const m = TYPED_PAYMENT.exec(text);
  return m ? { action: "transfer_eth", recipient: m[2]!, amountEth: m[1]! } : null;
}

/** Document kinds send their reply as outside content, so the card still asks for the document ticks. */
export type ChoiceKind = "amount" | "send" | "contact" | "token" | "pay" | "collision" | "missing" | "ask" | "document" | "document-single" | "document-contact";

/** The chat server's answers to "is this saved name your contact here?" (packages/agent/span_reader/redaction.py). */
const COLLISION_YES = /^Yes, it is my contact (.{1,64})\.$/;
const collisionNo = (name: string) => `No, ${name} is not a contact.`;

/**
 * One question on the page's answer card. A card asks all its rows at once and sends every answer in one message,
 * one line per row, in row order.
 */
export interface QuestionRow {
  readonly key: string;
  readonly kind: ChoiceKind;
  readonly choices: readonly ReplyChoice[];
  /** What the row asks about, named in its question: the saved name, the amount as written, the missing field. */
  readonly subject?: string;
  /** The assistant's own question (kind "ask"): model text, shown as the assistant's, never as the page's. */
  readonly question?: string;
  /** The intent layer's reason, for the user (send buttons). */
  readonly why?: string;
  /** The user may type the answer instead: an amount (checked before it is taken) or other text. */
  readonly input?: "amount" | "text";
  /** The proposal call that asked, when its arguments can be sent again with the answer (propose_transfer or propose_swap). */
  readonly call?: number;
  /** The row asks about a swap (check_swap, propose_swap): its question says "swap", not "send". */
  readonly swap?: true;
}

/**
 * A token row's subject when it is short plain text (a mistyped symbol, "usdcc"): quoted in a question note. A name or
 * amount the user typed is never quoted: a hosted model sees it hidden in the user's message, and a misspelt name
 * ("malay") is no saved contact, so the chat server would not hide it in the note (span_reader/redaction.py).
 */
const NOTE_SUBJECT = /^[0-9A-Za-z.,…'_ -]{1,40}$/;
const subjectOf = (r: QuestionRow): string => (r.kind === "token" && r.subject && NOTE_SUBJECT.test(r.subject) ? ` "${r.subject}"` : "");
const labelsOf = (r: QuestionRow): string => r.choices.map((c) => c.label).join(", ");

/** What each kind of row asked, for questionNote. The model's own questions (ask), the payment buttons (send),
 * saved-name collisions and documents' choices are left out: askPairs keeps the first, the card records and the
 * collision answers say the others, and document values are never kept (#409). */
const ASKED: Partial<Record<ChoiceKind, (r: QuestionRow) => string>> = {
  contact: (r) => `which saved contact is meant${subjectOf(r)}, offering ${labelsOf(r)}`,
  token: (r) => `which token is meant${subjectOf(r)}, offering ${labelsOf(r)}`,
  pay: (r) => `which token to pay with, offering ${labelsOf(r)}`,
  amount: (r) => `how to read the amount${subjectOf(r)}, offering ${labelsOf(r)}`,
  missing: (r) =>
    r.subject === CURRENCY
      ? "for the amount in US dollars or ETH, or the exchange rate, since the user gave it in another currency; the user types it"
      : `for the ${r.subject && NOTE_SUBJECT.test(r.subject) ? r.subject : "missing value"}, which the user types`,
};

/**
 * A page note saying what a question card asked, for the model's later turns, or null when it asked nothing it
 * needs: written by code from the rows (saved contact names, listed token symbols, amount readings). The user's next
 * message is the answer; without this, an earlier turn's question is cut out (#409) and the answer is a bare word
 * nothing ties to the question, so the model asked again (#553).
 */
export function questionNote(rows: readonly QuestionRow[]): string | null {
  const asked = rows.flatMap((r) => {
    const say = ASKED[r.kind];
    return say ? [say(r)] : [];
  });
  return asked.length ? `[question] The app asked the user on a card ${asked.join("; and ")}. The user's next message answers it.` : null;
}

/** What a picked button settles for the rest of the request, for pickNote: only values code checked against the row. */
const PICKED: Partial<Record<ChoiceKind, { what: string; ok: (reply: string) => boolean }>> = {
  contact: { what: "the saved contact", ok: (v) => v.length <= 64 && CONTACT_NAME.test(v) },
  token: { what: "the token", ok: (v) => TOKEN_SYMBOL.test(v) },
  pay: { what: "the token to pay with", ok: (v) => TOKEN_SYMBOL.test(v) },
};

/**
 * A page note saying what the user picked on a question card, or null when no button settled anything a later turn
 * needs: written by code, holding only a value the row itself offered (a saved contact name, a listed token symbol),
 * never a typed answer. Kept with the answer's turn, so a later turn (after another question, a rate) still knows the
 * pick and does not look up the user's first word again (#553).
 */
export function pickNote(rows: readonly QuestionRow[], picked: Readonly<Record<string, string>>, typed: readonly string[]): string | null {
  const said = rows.flatMap((r) => {
    const rule = PICKED[r.kind];
    const reply = picked[r.key];
    if (!rule || reply === undefined || typed.includes(r.key)) return [];
    const choice = r.choices.find((c) => c.reply === reply);
    return choice && choice.label === reply && rule.ok(reply) ? [`${rule.what} ${reply}`] : [];
  });
  return said.length
    ? `[picked] On the card the user picked ${said.join(" and ")}. It replaces what they first wrote for it, for the rest of this request: use it as is and do not look up their first words again.`
    : null;
}

/**
 * The rows for collisions: the chat server found saved contacts' names in the message where the words may mean
 * something else, and asks before any model reads it. Anything malformed shows no rows at all.
 */
export function collisionRowsFrom(collision: unknown): QuestionRow[] | null {
  if (!Array.isArray(collision)) return null;
  const rows: QuestionRow[] = [];
  for (const q of collision as unknown[]) {
    const { contact, choices } = (q ?? {}) as { contact?: unknown; choices?: unknown };
    if (typeof contact !== "string" || contact.length > 64 || !CONTACT_NAME.test(contact) || !Array.isArray(choices) || choices.length !== 2) return null;
    const [yes, no] = choices.map((c) => (c ?? {}) as { label?: unknown; reply?: unknown });
    if (typeof yes?.reply !== "string" || COLLISION_YES.exec(yes.reply)?.[1] !== contact || no?.reply !== collisionNo(contact)) return null;
    if ([yes, no].some((c) => typeof c?.label !== "string" || c.label.length > 100)) return null;
    rows.push({ key: `collision-${rows.length}`, kind: "collision", subject: contact, choices: [yes, no].map((c) => ({ label: c!.label as string, reply: c!.reply as string })) });
  }
  return rows;
}

/**
 * The rows for the assistant's own questions (ask_clarification), from the registry's checked result. Each may also
 * be answered in the user's own words. Anything malformed shows no rows.
 */
export function askRowsFrom(toolName: string, toolResult: unknown): QuestionRow[] {
  if (toolName !== "ask_clarification" || typeof toolResult !== "object" || toolResult === null) return [];
  const { ok, result } = toolResult as { ok?: unknown; result?: { status?: unknown; questions?: unknown } };
  if (ok !== true || result?.status !== "asked" || !Array.isArray(result.questions)) return [];
  const rows: QuestionRow[] = [];
  for (const q of result.questions as unknown[]) {
    const { question, choices } = (q ?? {}) as { question?: unknown; choices?: unknown };
    if (typeof question !== "string" || !Array.isArray(choices) || !choices.every((c): c is string => typeof c === "string")) return [];
    rows.push({ key: `ask-${rows.length}`, kind: "ask", question, choices: choices.map((c) => ({ label: c, reply: c })), input: "text" });
  }
  return rows;
}

/** The decimal and unit of an amount reading's label ("0.5 ETH"), or null. */
export function readingOf(label: string): { decimal: string; unit: string } | null {
  const m = /^(\d{1,30}(?:\.\d{1,18})?) ([A-Za-z][A-Za-z0-9.]{0,19})$/.exec(label);
  return m ? { decimal: m[1]!, unit: m[2]! } : null;
}

const AMOUNT_KEYS = ["amountEth", "amountUsd", "amount", "amountIn", "amountOut"] as const;

/** One proposal call of a turn the page may send again: its tool and arguments. */
export interface ProposalCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/** The units an amount argument may be read in: a swap's side's token, a transfer's ETH, USD or token. */
function unitsOf(key: string, args: Record<string, unknown>, nativeSymbol: string): string[] {
  const token = (v: unknown) => (String(v ?? "").toUpperCase() === "ETH" || String(v ?? "") === nativeSymbol ? [nativeSymbol, "ETH"] : [String(v ?? "")]);
  if (key === "amountIn") return token(args.tokenIn);
  if (key === "amountOut") return token(args.tokenOut);
  if (key === "amountEth") return [nativeSymbol, "ETH"];
  if (key === "amountUsd") return ["USD"];
  // `amount` in a call that names ETH itself is ETH (packages/core/intent/proposal.ts); one that names no asset was refused.
  return args.token === undefined && args.action === "transfer_eth" ? [nativeSymbol, "ETH"] : token(args.token);
}

/**
 * The propose_transfer or propose_swap call that asked the card's questions, with the user's answers put in: the page
 * proposes it itself, through every check, so the model need not make the call again. Null when an answer needs
 * reading (typed, a missing value) or the rows came from more than one call, or none.
 */
export function reproposal(rows: readonly QuestionRow[], picked: Readonly<Record<string, string>>, typed: readonly string[], calls: readonly ProposalCall[], nativeSymbol = "ETH"): ProposalCall | null {
  const call = rows[0]?.call;
  if (call === undefined || !calls[call] || rows.some((r) => r.call !== call || typed.includes(r.key))) return null;
  const { name } = calls[call];
  const args: Record<string, unknown> = { ...calls[call].args };
  for (const r of rows) {
    const reply = picked[r.key];
    if (reply === undefined) return null;
    if (r.kind === "contact") args.recipient = reply;
    else if (r.kind === "token") args.token = reply;
    else if (r.kind === "pay") args.tokenIn = reply;
    else if (r.kind === "send") {
      // Only the choice the intent layer marked as going ahead: "Don't send it" proposes nothing.
      if (r.choices.find((c) => c.reply === reply)?.proceed !== true) return null;
    } else if (r.kind === "amount") {
      const reading = readingOf(r.choices.find((c) => c.reply === reply)?.label ?? "");
      const key = AMOUNT_KEYS.find((k) => typeof args[k] === "string");
      // The reading's unit must be the field's: "55 USDC" never goes into amountEth.
      if (!reading || !key || !unitsOf(key, args, nativeSymbol).some((u) => u.toUpperCase() === reading.unit.toUpperCase())) return null;
      args[key] = reading.decimal;
    } else return null;
  }
  return { name, args };
}

/** The transfer and swap fields a reason asks for without offering choices: the user types them on the card. */
const TYPED_FIELDS = new Set(["recipient", "amount", "pay", "receive"]);
const TYPED_CODES = new Set(["MISSING_VALUE", "UNKNOWN_CONTACT", "AMBIGUOUS_CONTACT", "OTHER_CURRENCY"]);
/**
 * The subject of a typed row for an amount the user gave in another currency (#551): the card asks for it in US dollars
 * or ETH, or the exchange rate, as text. Never currencies as buttons: the user already chose one.
 */
export const CURRENCY = "currency";

/**
 * The fields one transfer or swap tool result asks the user to type (no choices to offer), in its order. An amount
 * in another currency is CURRENCY.
 */
export function typedFieldsFrom(toolName: string, toolResult: unknown): string[] {
  if (!INTENT_TOOLS.has(toolName) || typeof toolResult !== "object" || toolResult === null) return [];
  const { ok, result } = toolResult as { ok?: unknown; result?: unknown };
  if (ok !== true || typeof result !== "object" || result === null) return [];
  const { status, reasons } = result as { status?: unknown; reasons?: unknown };
  if (status !== "needs_clarification" || !Array.isArray(reasons)) return [];
  const out: string[] = [];
  for (const r of reasons as { field?: unknown; code?: unknown; choices?: unknown }[]) {
    if (typeof r?.field !== "string" || !TYPED_FIELDS.has(r.field) || !TYPED_CODES.has(String(r.code))) continue;
    if (Array.isArray(r.choices) && r.choices.length) continue;
    const subject = r.code === "OTHER_CURRENCY" ? CURRENCY : r.field;
    if (!out.includes(subject)) out.push(subject);
  }
  return out;
}

export function isDocumentKind(kind: string | undefined): boolean {
  return kind === "document" || kind === "document-single" || kind === "document-contact";
}

/** One Pay button for a document (its payee's address, or the saved contact it names): the chat box stays free.. */
export function isSinglePayKind(kind: string | undefined): boolean {
  return kind === "document-single" || kind === "document-contact";
}


/** An open question locks the chat box until answered or "None of these". Only the newest counts. */
export class ChoiceGate {
  #open: string | null = null;
  #locks = true;

  get isOpen(): boolean {
    return this.#open !== null;
  }

  /** `group` is the open question (a card waiting for more of its answers). */
  holds(group: string): boolean {
    return this.#open === group;
  }

  /** Whether the open question keeps the chat box locked. An offer (a single Pay button) does not. */
  get locksComposer(): boolean {
    return this.#open !== null && this.#locks;
  }

  open(group: string, options: { lock?: boolean } = {}): void {
    this.#open = group;
    this.#locks = options.lock ?? true;
  }

  /** Closes the question if `group` is the one open. False for a stale or unknown group. */
  close(group: string | undefined): boolean {
    if (group === undefined || group !== this.#open) return false;
    this.#open = null;
    return true;
  }

  clear(): void {
    this.#open = null;
  }
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  payee_name: "Payee",
  payee_address: "Payee address",
  amount: "Amount",
};

/** One line of what the reader found: a payment value can carry a "check by eye" note. */
export interface ReaderFoundLine {
  readonly text: string;
  readonly checkByEye?: boolean;
}

/**
 * What the reader found in a document, for the user to see (shown, not saved): how much the assistant
 * reads, and the payment values code found (one payee and amount, paired lines, or values to choose
 * from), with what is missing to pay. Values are the reader's checked ones, shown as plain text, each
 * with a note when the user should check it by eye.
 */
export function readerFoundFrom(
  toolName: string,
  toolResult: unknown,
): { title: string; detail: string; lines: ReaderFoundLine[] } | null {
  const r = factsOf(toolName, toolResult) as (FactsResult & { pages?: unknown; lines?: unknown }) | null;
  if (!r) return null;
  const valued = (e: Valued): Omit<ReaderFoundLine, "text"> => ({
    ...(e.source?.check === "check_by_eye" ? { checkByEye: true } : {}),
  });
  const entries = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter((e): e is Valued & { name: string; value: string } => typeof e === "object" && e !== null && typeof (e as { name?: unknown }).name === "string" && typeof (e as { value?: unknown }).value === "string");
  const label = (name: string) => FIELD_LABELS[name] ?? name;
  const fields = entries(r.fields);
  const paired = (Array.isArray(r.lines) ? r.lines : []).filter((l): l is Valued & { payee_address: string; amount: string } => typeof l === "object" && l !== null && typeof (l as { payee_address?: unknown }).payee_address === "string" && typeof (l as { amount?: unknown }).amount === "string");
  const out: ReaderFoundLine[] = fields.map((f) => ({ text: `${label(f.name)}: ${f.value}`, ...(f.name === "payee_name" ? {} : valued(f)) }));
  for (const l of paired) out.push({ text: `Payment line: ${l.amount} to ${l.payee_address}`, ...valued(l) });
  const choices = entries(r.candidates);
  if (r.needsUserChoice === true && choices.length) out.push({ text: `${choices.length} possible payee(s) or amount(s): you choose which one to pay.` });
  if (!fields.length && !paired.length && !choices.length) out.push({ text: "No payment details were found in the page's text." });
  else if (!paired.length && !fields.some((f) => f.name === "payee_address") && r.needsUserChoice !== true) {
    out.push({ text: "No wallet address on the page: to pay, type the address or a contact name." });
  }
  const pages = typeof r.pages === "number" && r.pages > 0 ? r.pages : 0;
  return {
    title: "What the reader found in the document",
    detail: `The assistant reads the document's visible text${pages > 1 ? ` (${pages} pages)` : ""}; hidden parts were removed. Code found these payment details:`,
    lines: out,
  };
}

