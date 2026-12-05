import type { IntentLayer, MessagePart } from "#packages/core/intent/index.js";
import { MAX_INTENT_DOCUMENTS } from "#packages/core/intent/index.js";
import type { ConversationMessage } from "../../chat/lib/chat-loop.js";
import { askRowsFrom } from "../../chat/lib/choices.js";
import { PAGE } from "../../../lib/config.js";

/**
 * One chat is one ordered list of entries (saved in general.db). The screen and the model's context
 * are both built from it, by the pure functions below.
 */

type Base = { id: string; turnId: string; at: number };

/** off_topic: the chat server's topic check refused the message; the refusal is the turn's reply (no warning shown). */
export type UserStatus = "running" | "ok" | "blocked" | "failed" | "stopped" | "local" | "off_topic";

export type UserEntry = Base & {
  kind: "user";
  /** The tagged prompt with keys and seed phrases removed: shown, and what the model gets (userTextForModel). */
  redacted: string;
  status: UserStatus;
  /** Safe text: why the turn was blocked or failed. */
  reason?: string;
  /** Sent as outside content: a document's Pay button or one of its candidates. */
  origin?: "pasted";
  /** Text was pasted into the chat box before sending: a limit order does not count the message as typed. */
  draftPasted?: true;
  /**
   * Where that pasted text sits in the typed text (the prompt before its tags): [start, end) pairs, in
   * order. Shown highlighted, and given to the intent layer as pasted when the chat is reopened. A message
   * with draftPasted and no ranges (saved before they were kept) counts as pasted as a whole.
   */
  pastedRanges?: PastedRange[];
};

export type PastedRange = [number, number];

export type ToolCall = { id: string; name: string; args: string; ok?: boolean; result?: unknown; forModel?: unknown };

type Incomplete = "max_tokens" | "refusal" | "other";

export type AssistantEntry = Base & {
  kind: "assistant";
  action: "tool_call" | "final";
  /** page: calls and answers code made (the Pay button, local answers). */
  by: "model" | "page";
  text?: string;
  reasoning?: string;
  incomplete?: Incomplete;
  toolCalls?: ToolCall[];
};

/**
 * "question": what a question card asked (choices.ts questionNote); "pick": what the user picked on it (pickNote). Both
 * are for the model's later turns and not shown: the card and the user's answer are.
 */
export type EthpsEntry = Base & { kind: "ethps"; type: "info" | "warning" | "error" | "blocked" | "correction" | "question" | "pick"; text: string };

/** The page's notes that go to the model's later turns (turnMessages) and that the chat does not show, apart from corrections. */
const MODEL_NOTES: ReadonlySet<EthpsEntry["type"]> = new Set(["correction", "question", "pick"]);
const HIDDEN_NOTES: ReadonlySet<EthpsEntry["type"]> = new Set(["question", "pick"]);

/** What a card is about: a transfer or swap, a limit-order step, or a MetaMask request. */
export type CardKind = "transfer" | "limit" | "wallet";

/**
 * A card the turn left in the chat, saved so it comes back with the chat. Only what never changes is saved
 * here: its state is read live from the record it points to (`ref`), which is the one source of truth, by
 * the one function that makes its line for both the chat and the model (`cardLine` in chat/lib/cards.ts).
 */
export type CardEntry = Base & {
  kind: "card";
  card: CardKind;
  /** The proposal, limit-order or wallet request id. */
  ref: string;
  /** What was checked or prepared, starting with its verb ("checked a transfer of …"). */
  text: string;
  /** Why a transfer is not paid automatically: shown while it waits. */
  note?: string;
  /** The line for its final state, saved once it has one: shown when the record is gone. */
  outcome?: string;
  /** The user's requests it stands for (intent-layer claims): not proposed again once the chat is reopened. */
  claims?: string[];
};

export type Entry = UserEntry | AssistantEntry | EthpsEntry | CardEntry;

// ---- tags in the user's prompt ------------------------------------------------------------------

/**
 * Makes typed and pasted text unable to open or close a tag of ours, or fake the server's
 * untrusted-data markers: each `<` that starts one becomes `‹`. packages/agent/document_context.py
 * escape_tags applies the same rule (tests/shared/escape-tags.json keeps the two in step).
 */
const TAG_START = /<+(?=[ \t\n\r\f\v]*\/?[ \t\n\r\f\v]*(?:document|link|pasted|choice|pdf)(?![A-Za-z0-9_])|[ \t\n\r\f\v]*(?:end_)?untrusted_data)/gi;

export function escapeTags(text: string): string {
  return text.replace(TAG_START, (m) => "‹".repeat(m.length));
}

const attr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unattr = (v: string) => v.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export type Attachment = { kind: "document"; id: string; name: string } | { kind: "link"; id: string; url: string };
/** A chosen answer: its row kind and text, and the page's note of what was picked (choices.ts pickNote), saved with its turn. */
export type Choice = { kind: string; text: string; note?: string };

/** The prompt as saved and sent: typed text, then pasted blocks, the chosen answer and the attachments' tags. */
export function buildUserText(typed: string, pasted: readonly string[] = [], attachments: readonly Attachment[] = [], choice?: Choice): string {
  return [
    escapeTags(typed),
    ...pasted.map((p) => `<pasted>${escapeTags(p)}</pasted>`),
    ...(choice ? [`<choice kind="${attr(choice.kind)}">${escapeTags(choice.text)}</choice>`] : []),
    ...attachments.map((a) => (a.kind === "document" ? `<document id="${a.id}" name="${attr(a.name)}"/>` : `<link id="${a.id}" url="${attr(a.url)}"/>`)),
  ]
    .filter((s) => s !== "")
    .join("\n");
}

/** A message part as the screen shows it: typed, or pasted into the chat box (highlighted). */
export type ShownPart = { text: string; pasted: boolean };

type UserPiece =
  | { kind: "text" | "pasted" | "choice"; text: string }
  | { kind: "message"; parts: ShownPart[] }
  | { kind: "document"; id: string; name: string }
  | { kind: "link"; id: string; url: string };

const TAG = /<pasted>([\s\S]*?)<\/pasted>|<choice kind="[^"]*">([\s\S]*?)<\/choice>|<document id="([0-9a-f]{32})" name="([^"]*)"\/>|<link id="([0-9a-f]{32})" url="([^"]*)"\/>/g;

/** A saved prompt split into what the screen draws: text, pasted quotes, the chosen answer and chips. */
export function parseUserText(text: string): UserPiece[] {
  const out: UserPiece[] = [];
  let cursor = 0;
  const plain = (end: number) => {
    const t = text.slice(cursor, end).replace(/^\n|\n$/g, "");
    if (t.trim()) out.push({ kind: "text", text: t });
  };
  for (const m of text.matchAll(TAG)) {
    plain(m.index);
    cursor = m.index + m[0].length;
    if (m[1] !== undefined) out.push({ kind: "pasted", text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: "choice", text: m[2] });
    else if (m[3] !== undefined) out.push({ kind: "document", id: m[3], name: unattr(m[4] ?? "") });
    else out.push({ kind: "link", id: m[5] as string, url: unattr(m[6] ?? "") });
  }
  plain(text.length);
  return out;
}

// ---- what the model gets -----------------------------------------------------------------------

function byTurn(entries: readonly Entry[]): Entry[][] {
  const turns = new Map<string, Entry[]>();
  for (const e of entries) turns.set(e.turnId, [...(turns.get(e.turnId) ?? []), e]);
  return [...turns.values()];
}

/** A chosen answer as the model reads it: its plain text, as the turn that sent it gave it (only the screen needs the tag). */
const CHOICE = /<choice kind="[^"]*">([\s\S]*?)<\/choice>/g;

/**
 * A saved prompt as the model gets it, the same text its own turn sent: a chosen answer is plain text (the
 * chat server reads a collision answer word for word, span_reader/redaction.py); attachment tags stay.
 */
export function userTextForModel(redacted: string): string {
  return redacted.replace(CHOICE, (_m, text: string) => text);
}

/** The pasted parts as ranges of the text the parts add up to. */
export function pastedRangesOf(parts: readonly MessagePart[]): PastedRange[] {
  const out: PastedRange[] = [];
  let at = 0;
  for (const p of parts) {
    const end = at + p.text.length;
    const last = out.at(-1);
    if (p.origin === "pasted" && end > at) {
      if (last && last[1] === at) last[1] = end;
      else out.push([at, end]);
    }
    at = end;
  }
  return out;
}

/** The text split into typed and pasted parts by its ranges. Ranges that do not fit it make all of it pasted. */
export function partsByRanges(text: string, ranges: readonly PastedRange[]): MessagePart[] {
  const parts: MessagePart[] = [];
  let pos = 0;
  for (const [s, e] of ranges) {
    if (s < pos || e <= s || e > text.length) return [{ text, origin: "pasted" }];
    if (s > pos) parts.push({ text: text.slice(pos, s), origin: "typed" });
    parts.push({ text: text.slice(s, e), origin: "pasted" });
    pos = e;
  }
  if (pos < text.length) parts.push({ text: text.slice(pos), origin: "typed" });
  return parts;
}

/**
 * A saved prompt as its turn sent it: the model's text, and which parts are outside content (the
 * attachment tags, the text pasted into the chat box; all of it when it was sent as pasted). `typed`:
 * the text without the tags.
 */
export function userMessage(e: Pick<UserEntry, "redacted" | "origin" | "draftPasted" | "pastedRanges">): { text: string; typed: string; parts?: MessagePart[] } {
  const text = userTextForModel(e.redacted);
  const attachments = parseUserText(e.redacted).filter((p): p is Attachment => p.kind === "document" || p.kind === "link");
  const tags = attachments.length ? buildUserText("", [], attachments) : "";
  const typed = tags ? text.slice(0, -tags.length).replace(/\n$/, "") : text;
  const typedParts: MessagePart[] | null =
    e.origin === "pasted" || (e.draftPasted && !e.pastedRanges) ? [{ text: typed, origin: "pasted" }]
    : e.pastedRanges?.length ? partsByRanges(typed, e.pastedRanges)
    : null;
  if (!tags) return { text, typed, ...(typedParts ? { parts: typedParts } : {}) };
  return { text, typed, parts: [...(typedParts ?? [{ text: typed, origin: "typed" as const }]), { text: `\n${tags}`, origin: "pasted" }] };
}

/**
 * A saved prompt as the chat box had it: its typed text, whether text was pasted into it and which.
 * Retry and the Up/Down history send it again with the same pasted parts.
 */
export function sentDraft(e: Pick<UserEntry, "redacted" | "origin" | "draftPasted" | "pastedRanges">): { text: string; pasted: boolean; pastes: string[] } {
  const { typed } = userMessage(e);
  if (!e.draftPasted) return { text: typed, pasted: false, pastes: [] };
  const pastes = e.pastedRanges ? partsByRanges(typed, e.pastedRanges).filter((p) => p.origin === "pasted").map((p) => p.text) : [typed];
  return { text: typed, pasted: true, pastes };
}

/**
 * A saved prompt as the model gets it, with the text pasted into the chat box marked <pasted>…</pasted>,
 * so the model does not call it typed. Typed and pasted text cannot fake the tag (escapeTags).
 */
export function modelUserText(e: Pick<UserEntry, "redacted" | "origin" | "draftPasted" | "pastedRanges">): string {
  const text = userTextForModel(e.redacted);
  if (!e.pastedRanges?.length || e.origin === "pasted") return text;
  const { typed } = userMessage(e);
  const marked = partsByRanges(typed, e.pastedRanges).map((p) => (p.origin === "pasted" ? `<pasted>${p.text}</pasted>` : p.text));
  return marked.join("") + text.slice(typed.length);
}

/** What the screen draws for a saved prompt: its pasted text highlighted within the typed text. */
export function userPieces(e: Pick<UserEntry, "redacted" | "origin" | "draftPasted" | "pastedRanges">): UserPiece[] {
  const pieces = parseUserText(e.redacted);
  if (!e.pastedRanges?.length || e.origin === "pasted") return pieces;
  const parts = partsByRanges(userMessage(e).typed, e.pastedRanges).map((p) => ({ text: p.text, pasted: p.origin === "pasted" }));
  return [{ kind: "message", parts }, ...pieces.filter((p) => p.kind !== "text")];
}

/** Turns that reached the model and finished (`ok`, `local`): the model's history and the intent layer's record. Blocked and stopped turns stay out. */
function finishedTurns(entries: readonly Entry[]): Entry[][] {
  return byTurn(entries).filter((turn) => turn.some((e) => e.kind === "user" && (e.status === "ok" || e.status === "local")));
}

/** Newest distinct attachments in sent messages, including the message about to run. */
export function recentDocumentIds(entries: readonly Entry[], currentUserId: string): string[] {
  const ids = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.kind !== "user" || (entry.id !== currentUserId && entry.status !== "ok" && entry.status !== "local")) continue;
    for (const part of parseUserText(entry.redacted).reverse()) {
      if (part.kind !== "document" && part.kind !== "link") continue;
      ids.add(part.id);
      if (ids.size === MAX_INTENT_DOCUMENTS) return [...ids];
    }
  }
  return [...ids];
}

/**
 * Rebuilds the intent layer's record and the typed-messages list of a reopened chat from its finished
 * turns, as the turns fed them when they ran: the user's message, each tool result, then the requests its
 * cards stand for. A value read back from general.db then counts like one typed in this page.
 */
export function replayIntent(entries: readonly Entry[], intent: IntentLayer, typedMessages: { add(text: string, pasted: boolean): void }): void {
  for (const turn of finishedTurns(entries)) {
    const user = turn.find((e): e is UserEntry => e.kind === "user")!;
    const { text, typed, parts } = userMessage(user);
    intent.observeUserMessage(user.turnId, text, parts);
    typedMessages.add(typed, user.origin === "pasted" || user.draftPasted === true);
    for (const e of turn) {
      if (e.kind !== "assistant") continue;
      for (const c of e.toolCalls ?? []) if (c.result !== undefined) intent.observeToolResult(user.turnId, c.name, c.result, c.args);
    }
    for (const e of turn) if (e.kind === "card") for (const claim of e.claims ?? []) intent.markUsed?.(claim);
  }
}

/** The page's notes in the history: a page-written call whose result holds them, so they read as neither the user's words nor the model's. A declared tool (tool-specs.ts), so every provider accepts the call. */
export const NOTE_TOOL = "ethps_note";

/**
 * What stands in an earlier turn for what is not kept (#409). packages/agent/trusted_history.py uses the same
 * words: it cuts down what an older page sends the same way.
 */
export const PASTED_NOT_KEPT = "(pasted text, not kept)";
export const REPLY_NOT_KEPT = "(earlier reply, not kept)";
/** A chosen answer whose text came from a document (its Pay button or one of its candidates). */
export const DOCUMENT_CHOICE_NOT_KEPT = "(an answer taken from a document, not kept)";
/** A card's recipient the user never gave in their own words: pasted, from a document or a tool. */
export const ADDRESS_NOT_GIVEN = "an address not given in this chat";
/** More cards than this in one turn are sent as counts and totals, so later requests stay short. */
export const MAX_LISTED_CARDS = 10;

function notePair(id: string, notes: readonly string[]): ConversationMessage[] {
  return [
    { role: "assistant", parts: [{ type: "tool_call", id, name: NOTE_TOOL, arguments: "{}" }] },
    { role: "tool", parts: [{ type: "tool_result", tool_call_id: id, content: JSON.stringify({ ok: true, result: { notes } }), is_error: false }] },
  ];
}

/** The questions an assistant tool call asked (ask_clarification), as its registry-checked result has them. */
function askedQuestions(call: ToolCall): { question: string; choices: string[] }[] {
  return askRowsFrom(call.name, call.result).map((r) => ({ question: r.question!, choices: r.choices.map((c) => c.label) }));
}

/** The assistant's questions of an earlier turn, the one tool call later turns get again (trusted_history.py keeps the same). */
function askPairs(turn: readonly Entry[]): ConversationMessage[] {
  return turn.flatMap((e) =>
    e.kind !== "assistant" ? [] : (e.toolCalls ?? []).flatMap((c, i): ConversationMessage[] => {
      const questions = askedQuestions(c);
      if (!questions.length) return [];
      const id = `ask-${e.id.replace(/-/g, "").slice(0, 24)}-${i}`; // short: some APIs cap tool call ids at 40 characters
      return [
        { role: "assistant", parts: [{ type: "tool_call", id, name: "ask_clarification", arguments: JSON.stringify({ questions }) }] },
        { role: "tool", parts: [{ type: "tool_result", tool_call_id: id, content: JSON.stringify({ ok: true, result: { status: "asked", questions } }), is_error: false }] },
      ];
    }),
  );
}

const DOCUMENT_CHOICE = /<choice kind="document[^"]*">/;

/**
 * An earlier message as the model gets it in a later turn: the user's own words, with what was pasted into the
 * chat box (or sent from a document) replaced, and the attachment tags (the server says how to read them again).
 */
export function trustedUserText(e: Pick<UserEntry, "redacted" | "origin" | "draftPasted" | "pastedRanges">): string {
  const { text, typed } = userMessage(e);
  const words =
    DOCUMENT_CHOICE.test(e.redacted) ? DOCUMENT_CHOICE_NOT_KEPT
    : e.origin === "pasted" || (e.draftPasted && !e.pastedRanges) ? (typed ? PASTED_NOT_KEPT : "")
    : e.pastedRanges?.length ? partsByRanges(typed, e.pastedRanges).map((p) => (p.origin === "pasted" ? PASTED_NOT_KEPT : p.text)).join("")
    : typed.replace(/<pasted>[\s\S]*?<\/pasted>/g, PASTED_NOT_KEPT);
  const tags = text.slice(typed.length).replace(/^\n/, "");
  return [words, tags].filter(Boolean).join("\n");
}

/** A card as later turns get it, written by code from the record it points to (chat/lib/cards.ts cardRecord). */
export type CardRecord = {
  /** Its text and its state now, as the chat shows it. */
  readonly line: string;
  /** Its state alone ("Confirmed."), for the counts when a turn has more than MAX_LISTED_CARDS. */
  readonly status: string;
  /** What it moves, when known: for the totals. */
  readonly amount?: { readonly value: string; readonly unit: string };
};

const FULL_ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const SHORT_ADDRESS = /0x([0-9a-fA-F]{4})…([0-9a-fA-F]{4})(?![0-9a-fA-F])/g;
const ENS_NAME = /(?<![\w.-])(?:[a-z0-9-]+\.)+eth(?![\w-])/gi;

/** A record with every address and ENS name the user did not write in their own words (`typed`) replaced. */
function withGivenAddresses(line: string, typed: string): string {
  const own = typed.toLowerCase();
  const typedAddresses = own.match(FULL_ADDRESS) ?? [];
  return line
    .replace(FULL_ADDRESS, (a) => (own.includes(a.toLowerCase()) ? a : ADDRESS_NOT_GIVEN))
    .replace(SHORT_ADDRESS, (m, head: string, tail: string) =>
      typedAddresses.some((a) => a.startsWith(`0x${head.toLowerCase()}`) && a.endsWith(tail.toLowerCase())) ? m : ADDRESS_NOT_GIVEN)
    .replace(ENS_NAME, (n) => (own.includes(n.toLowerCase()) ? n : ADDRESS_NOT_GIVEN));
}

/** Decimal strings added exactly ("0.1" + "0.25" = "0.35"); null when one is not a plain decimal. */
function addDecimals(a: string, b: string): string | null {
  const parse = (v: string) => /^\d+(\.\d+)?$/.exec(v) ? { whole: v.split(".")[0]!, frac: v.split(".")[1] ?? "" } : null;
  const [x, y] = [parse(a), parse(b)];
  if (!x || !y) return null;
  const places = Math.max(x.frac.length, y.frac.length);
  const sum = (BigInt(x.whole + x.frac.padEnd(places, "0")) + BigInt(y.whole + y.frac.padEnd(places, "0"))).toString().padStart(places + 1, "0");
  const frac = sum.slice(sum.length - places).replace(/0+$/, "");
  return places && frac ? `${sum.slice(0, sum.length - places)}.${frac}` : sum.slice(0, sum.length - places);
}

/** Many cards of one turn as one line: how many, in which state, and what they move in all. */
function cardsSummary(records: readonly CardRecord[]): string {
  const states = new Map<string, number>();
  for (const r of records) {
    const state = (r.status.split(/(?<=\.)\s/)[0] ?? r.status).replace(/\.$/, "").toLowerCase();
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  const totals = new Map<string, string>();
  let unknown = 0;
  for (const r of records) {
    const sum = r.amount ? addDecimals(totals.get(r.amount.unit) ?? "0", r.amount.value) : null;
    if (r.amount && sum !== null) totals.set(r.amount.unit, sum);
    else unknown++;
  }
  const counts = [...states].map(([state, n]) => `${n} ${state || "unknown"}`).join(", ");
  const total = totals.size ? ` In all: ${[...totals].map(([unit, value]) => `${value} ${unit}`).join(", ")}${unknown ? ` (and ${unknown} without a known amount)` : ""}.` : "";
  return `[${records.length} cards, not listed one by one] ${counts}.${total}`;
}

/**
 * An earlier turn as the model gets it: the user's words, the page's notes (each card's record and the page's
 * corrections), its questions (askPairs), and REPLY_NOT_KEPT where the model replied. The model's words and its other
 * tool calls and results are not sent again (#409): they may repeat pasted or document text, and the records say what happened.
 */
function turnMessages(turn: readonly Entry[], cardRecord: (entry: CardEntry) => CardRecord, typed: string): ConversationMessage[] {
  const user = turn.find((e): e is UserEntry => e.kind === "user");
  const cards = turn.filter((e): e is CardEntry => e.kind === "card");
  const records = cards.map((c) => cardRecord(c));
  const many = cards.length > MAX_LISTED_CARDS;
  const notes: string[] = [];
  for (const e of turn) {
    if (e.kind === "card") {
      const i = cards.indexOf(e);
      if (!many) notes.push(`[card ${e.ref}] ${withGivenAddresses(records[i]!.line, typed)}`);
      else if (i === 0) notes.push(withGivenAddresses(cardsSummary(records), typed));
    } else if (e.kind === "ethps" && MODEL_NOTES.has(e.type)) notes.push(withGivenAddresses(e.text, typed));
  }
  const replied = turn.some((e) => e.kind === "assistant");
  const firstNote = turn.find((e) => e.kind === "card" || (e.kind === "ethps" && MODEL_NOTES.has(e.type)));
  return [
    ...(user ? [{ role: "user" as const, parts: [{ type: "text" as const, text: trustedUserText(user) }] }] : []),
    ...(notes.length ? notePair(`note-${firstNote!.id}`, notes) : []),
    ...askPairs(turn),
    ...(replied ? [{ role: "assistant" as const, parts: [{ type: "text" as const, text: REPLY_NOT_KEPT }] }] : []),
  ];
}

const sizeOf = (messages: readonly ConversationMessage[]) =>
  messages.reduce((n, m) => n + m.parts.reduce((k, p) => k + (p.type === "text" ? p.text.length : p.type === "tool_call" ? p.arguments.length : p.content.length), 0), 0);

/**
 * The earlier turns the model gets: only turns that reached it and finished (`ok`, `local`), whole
 * turns, newest first until `maxChars`, each cut down to what is trusted (turnMessages, #409).
 */
export function buildModelContext(entries: readonly Entry[], cardRecord: (entry: CardEntry) => CardRecord, maxChars: number = PAGE["web.context_max_chars"]): ConversationMessage[] {
  const finished = finishedTurns(entries);
  // What the user wrote in their own words anywhere in the chat: a record names only those addresses.
  const typed = finished.flatMap((turn) => turn.filter((e): e is UserEntry => e.kind === "user").map(trustedUserText)).join("\n");
  const turns = finished.map((turn) => turnMessages(turn, cardRecord, typed));
  const kept: ConversationMessage[][] = [];
  let size = 0;
  for (const turn of turns.reverse()) {
    size += sizeOf(turn);
    if (kept.length && size > maxChars) break;
    kept.unshift(turn);
  }
  return kept.flat();
}

// ---- what the screen shows ---------------------------------------------------------------------

export type ChatViewItem =
  | { kind: "user"; id: string; turnId: string; pieces: UserPiece[]; status: UserStatus; note?: string; reason?: string; retry?: boolean; direct?: boolean }
  | { kind: "assistant"; id: string; turnId: string; text: string; reasoning?: string; note?: string }
  | { kind: "card"; id: string; turnId: string; entry: CardEntry }
  | { kind: "ethps"; id: string; turnId: string; type: EthpsEntry["type"]; text: string };

const STATUS_NOTE: Partial<Record<UserStatus, string>> = {
  blocked: "Blocked: not sent to the assistant",
  failed: "Not sent",
  stopped: "Stopped",
  local: "Answered on this device",
};

const INCOMPLETE_NOTE: Record<Incomplete, string> = { max_tokens: "Reply cut off", other: "Reply cut off", refusal: "The assistant declined" };

/** What the screen shows for a chat. */
export function buildChatView(entries: readonly Entry[]): ChatViewItem[] {
  const out: ChatViewItem[] = [];
  for (const e of entries) {
    const at = { id: e.id, turnId: e.turnId };
    if (e.kind === "user") {
      const note = STATUS_NOTE[e.status];
      out.push({
        kind: "user", ...at, pieces: userPieces(e), status: e.status,
        ...(note ? { note } : {}), ...(e.reason ? { reason: e.reason } : {}), ...(e.status === "failed" ? { retry: true } : {}),
      });
    } else if (e.kind === "ethps") {
      // What a question card asked and what was picked on it are for the model only: the card and the answer show them.
      if (!HIDDEN_NOTES.has(e.type)) out.push({ kind: "ethps", ...at, type: e.type, text: e.text });
    } else if (e.kind === "card") {
      out.push({ kind: "card", ...at, entry: e });
    } else {
      if (e.text || e.reasoning || e.incomplete) {
        out.push({
          kind: "assistant", ...at, text: e.text ?? "",
          ...(e.reasoning ? { reasoning: e.reasoning } : {}),
          ...(e.incomplete ? { note: INCOMPLETE_NOTE[e.incomplete] } : {}),
        });
      }
    }
  }
  return out;
}
