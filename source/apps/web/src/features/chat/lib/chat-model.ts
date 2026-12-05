import { clarifiedAmount, judgeSaysYes, judgeText, unclearAmountQuestions, type MessagePart } from "#packages/core/intent/index.js";
import type { ProposalPause, TransferReview } from "#packages/core/controller/index.js";
import type { AddressFinding } from "#packages/core/reads/index.js";
import { collectPublicHashes, findSecret, ownSecret, redactSecrets, secretBlockedMessage, type SecretKind } from "#packages/core/privacy/index.js";
import { AccessLayerError, toErrorInfo } from "#packages/shared/errors/errors.js";
import type { Services } from "@/providers/services";
import { createChanges } from "@/lib/utils";
import { shortAddress } from "@/lib/format";
import { MAX_BLOCKED_MESSAGES, NETWORK, TOKENS, TOOL_LIMITS } from "@/lib/config";
import {
  bigintAsText,
  LOCAL_FALLBACK_NOTE,
  ModelUnavailableError,
  PrivateConnectionError,
  runChatTurn,
  SENT_DIRECTLY_NOTE,
  TURN_STOPPED,
  TurnStoppedError,
  withFirstToolCall,
  type TurnEvent,
} from "./chat-loop";
import {
  ChoiceGate,
  choicesFrom,
  reasonWhyFrom,
  sendChoicesFrom,
  tokenChoicesFrom,
  payChoicesFrom,
  collisionRowsFrom,
  contactChoicesFrom,
  documentChoicesFrom,
  documentReplyTransfer,
  contactDocumentPaymentFrom,
  isDocumentKind,
  isReproposedTool,
  isSinglePayKind,
  isSwapTool,
  readerFoundFrom,
  type ReaderFoundLine,
  reproposal,
  askRowsFrom,
  pickNote,
  questionNote,
  singleDocumentPaymentFrom,
  typedFieldsFrom,
  typedPaymentTransfer,
  type ChoiceKind,
  type ProposalCall,
  type QuestionRow,
  type ReplyChoice,
} from "./choices";
import { pastedParts } from "./composer";
import { limitToolRefusal, summaryOf } from "@/features/limit-orders/lib/limit-text";
import { directRelay, hasUntrustedText } from "@/features/transfers/lib/automation";
import { turnGroup } from "@/features/transfers/lib/batch";
import { reviewSummary } from "@/features/transfers/lib/transfer-review";
import {
  DOCUMENT_EXPIRED,
  documentExpiredIn,
  isPrivateLinkFailure,
  MAX_ATTACHMENTS,
  PRIVATE_LINK_NOT_OPENED,
  readableAttachmentIds,
  storedVerdict,
  type PanelVerdict,
  type StoredVerdict,
} from "@/features/documents/lib/documents";
import { MODEL_UNAVAILABLE_NOTE } from "@/features/direct/lib/direct-form";
import { buildTurnRecord, type FlowEvent, type TurnRecord } from "./turn-flow";
import { buildChatView, buildModelContext, buildUserText, modelUserText, parseUserText, pastedRangesOf, recentDocumentIds, replayIntent, sentDraft, userMessage, type AssistantEntry, type Attachment, type CardEntry, type CardKind, type ChatViewItem, type Choice, type Entry, type EthpsEntry, type PastedRange, type UserEntry, type UserStatus } from "@/features/sessions/lib/entries";
import { cardLine, cardRecord, cardStatus } from "./cards";
import { chatTitle, cleanTitle, NEW_CHAT, newChatId } from "@/features/sessions/lib/chat-store";
import { pickOf, refOf, sameRef, switchNotice, withRoute, type ModelPick, type ModelRef } from "@/features/model-picker/lib/models";

/** What the chat shows besides its saved entries: gone after a reload (answer buttons, panels). */
type TransientItem =
  | { kind: "document"; verdict: StoredVerdict; documentId?: string; busy?: boolean }
  /**
   * The answer card: its rows are asked at once and answered in one message. `picked`: each row's answer so far;
   * `typed`: rows the user typed; `calls`: the propose_transfer / propose_swap calls rows refer to; `none`: None of these.
   */
  | { kind: "choices"; group: string; rows: readonly QuestionRow[]; picked: Readonly<Record<string, string>>; typed: readonly string[]; calls: readonly ProposalCall[]; none?: boolean; disabled?: boolean }
  | { kind: "pause"; max: number | null }
  | { kind: "reader-found"; title: string; detail: string; lines: readonly ReaderFoundLine[] }
  /** The page could not save the chat: said once, never saved itself. */
  | { kind: "unsaved"; text: string }
  /** A prompt holding a secret: only this error is shown; the prompt is never saved, sent or remembered. */
  | { kind: "secret"; text: string };
export type ChatItem = ChatViewItem | (TransientItem & { readonly id: string });

/** A message whose link has a warning waits for "Continue anyway", so its turn runs with the page. */
export const HELD_FOR_LINK =
  "Your message is waiting: the link above has a warning. Read it, then press Continue anyway to send your message with the page, or type a new message to go on without it.";
/** A chat with chats.max_blocked_messages blocked messages takes no more: said once, saved with the chat. */
export const CHAT_ENDED = `This chat has ${MAX_BLOCKED_MESSAGES} blocked messages, so it takes no more. Start a new chat to go on.`;
/** "Continue anyway" on a link with no message waiting: it is only marked, never sent with a later message. */
export const CONTINUED_FOR_NEXT = "The page was not sent. To use it, send the link again in a new message.";

/** A file in the chat box: checked as soon as it is attached; `verdict` is null while the reader checks it. */
export interface DraftAttachment {
  readonly key: string;
  readonly file: File;
  readonly verdict: PanelVerdict | null;
  readonly busy?: boolean;
}

/** A message held back until the user decides on its flagged links. */
interface HeldTurn {
  readonly text: string;
  readonly origin: "typed" | "pasted";
  readonly choice: Choice | undefined;
  readonly userId: string;
  readonly waitingFor: Set<string>;
  /** Its own files and links: they go with it on Continue anyway. */
  readonly attachments: readonly PanelVerdict[];
  /** Sent with "Send without hiding my address": Continue anyway sends it directly too (#260). */
  readonly direct: boolean;
}

/** The running turn: its user entry, and the entries its steps made so far. */
interface Turn {
  readonly turnId: string;
  readonly userId: string;
  calls: AssistantEntry | null;
  final: AssistantEntry | null;
}

const REPLYING = "The assistant is replying";
const newId = () => globalThis.crypto.randomUUID();
const blank = () => ({ id: newChatId(), title: NEW_CHAT, renamed: false });
// No lastModified: a pasted file gets a new one on every paste.
const sameFile = (a: File, b: File) => a.name === b.name && a.size === b.size && a.type === b.type;

/** The open chat and everything a turn does, without any markup. Its entries are saved in general.db. */
export class ChatModel {
  readonly changes = createChanges();
  items: readonly ChatItem[] = [];
  session: { readonly id: string; readonly title: string; readonly renamed: boolean } = blank();
  /** True while a turn runs: opening, starting or deleting a chat waits, and nothing it set up can be approved. */
  busy = false;
  turnInProgress = false;
  status = "";
  /** Debug mode only: the open chat's turns, for the Agent communication tab. */
  turns: readonly TurnRecord[] = [];
  readonly choiceGate = new ChoiceGate();
  /** Said under the chat box after the chat moved to another model, until the next message (models.ts switchNotice). */
  modelNotice: string | null = null;

  #s: Services;
  /** The open chat's own model (the picker); null: the app-wide model. Saved with the chat. */
  #model: ModelPick | null = null;
  /** The user pasted into the chat box since the last message (pasted text is outside content). */
  #draftPasted = false;
  #draftPastes: string[] = [];
  #nextId = 1;
  #entries: Entry[] = [];
  /** The open chat exists on the chat server. */
  #created = false;
  #transient: { after: string | null; item: ChatItem }[] = [];
  /** The chat each card of this page load is in. Cards from earlier loads cannot be approved any more. */
  #cardChats = new Map<string, string>();
  #saving: Promise<void> = Promise.resolve();
  #unsavedShown = false;
  #opening = 0;
  #turn: Turn | null = null;
  /** Verdicts checked in this page load, by document id: only these can still be confirmed. */
  #liveDocuments = new Map<string, PanelVerdict>();
  #turnEvents: FlowEvent[] = [];
  #savingTurns: Promise<void> = Promise.resolve();
  /** A message waiting for "Continue anyway" on its flagged links (HELD_FOR_LINK). */
  #held: HeldTurn | null = null;
  /** The chat box's files: they belong to the open chat and go only with the message they were attached to. */
  #attachments: readonly DraftAttachment[] = [];
  #choiceGroups = 0;
  /** The model's replies of turns that ended with an answer card: the card asks, so they are not shown twice. */
  #pauseShown = false;
  /** The running turn's Stop; null when no turn can be stopped. */
  #stop: AbortController | null = null;
  /** Messages not sent because the private connection was down: they offer "Send without hiding my address" (#260). */
  #privateFailed = new Set<string>();
  /** The next send() was asked for by that button: only its turn may go without the private connection. */
  #directNext = false;

  constructor(services: Services) {
    this.#s = services;
    services.lendChatCards({ revoke: (id) => this.revokeCard(id) });
    services.onAudit((e) => this.#debug({ kind: "audit", type: e.type, reasonCode: e.reasonCode }));
    services.onJudge((j) => this.#debug({ kind: "judge", ...j }));
    const attach = () => {
      const { controller, limits, automations } = services.core;
      if (!controller) return;
      unsubscribe();
      // Cards read their state from these records: a change redraws them and saves a final state.
      const changed = () => this.#settleCards();
      controller.subscribe(changed);
      limits?.subscribe(changed);
      automations?.subscribe(changed);
      controller.onProposalPauseChanged((p) => this.#showPause(p));
      changed();
    };
    const unsubscribe = services.core.changes.subscribe(attach);
    this.#setOpenModel(this.#lastPicked());
    // The app-wide model changed (.env or ethps.toml): a chat not started yet moves to it, as new chats do.
    services.models.appModelChanges.subscribe(() => {
      if (this.#created || this.busy) return;
      this.#setOpenModel(this.#lastPicked());
      this.#refresh();
    });
    const { store, changes } = services.sessions;
    void store.refresh().then(() => changes.notify(), () => {});
    const last = store.current();
    if (last) void this.open(last);
  }

  /** The open chat's model: its own pick, else the app-wide model. Null while the chat server has not said which that is. */
  get model(): ModelRef | null {
    return refOf(this.#model) ?? refOf(this.#s.models.catalog?.default);
  }

  /** The open chat's own pick (with its effort or thinking); null on the app-wide model. */
  get modelPick(): ModelPick | null {
    return this.#model;
  }

  /** The open chat's messages are paid through the zkAPI client: its own hosted pick on the zkAPI route, or the app-wide zkapi model. */
  get paidThroughZkapi(): boolean {
    const pick = this.#model ? withRoute(this.#model, this.#s.models.settings.route) : this.#s.models.catalog?.default;
    return pick?.provider === "zkapi";
  }

  /** The pick a new chat starts on (the one picked last, anywhere); null: the app-wide model. */
  get newChatPick(): ModelPick | null {
    return this.#lastPicked();
  }

  /**
   * Moves the open chat to `pick`, or with null to the app-wide model (the picker calls it once the model can answer). Its next message goes there with
   * the whole chat; `modelNotice` says what that means when the chat now leaves this computer or starts fresh.
   */
  setModel(pick: ModelPick | null): void {
    // null: back on the app-wide model, which the chat then runs on without a pick (saved as none).
    const to = refOf(pick) ?? refOf(this.#s.models.catalog?.default);
    if (!to || this.busy) return;
    // Only a chat with messages has something to say about them going elsewhere or starting fresh.
    if (this.#created && !sameRef(this.model, to)) this.modelNotice = switchNotice(this.model, to, pick?.provider === "claude_cli");
    this.#setOpenModel(pick);
    if (this.#created) {
      const { id } = this.session;
      this.#queue(() => this.#s.sessions.store.update(id, { model: pick }));
    }
    this.#refresh();
  }

  #setOpenModel(pick: ModelPick | null): void {
    this.#model = pick;
    this.#s.openChat.model = pick;
    // On the app-wide model: it is got ready as a picked one would be (loaded first when it runs on this computer).
    if (!pick) void this.#s.models.loadAppModel();
  }

  /** A new chat starts on the model picked last, anywhere. */
  #lastPicked(): ModelPick | null {
    const { settings } = this.#s.models;
    return settings.last ? pickOf(settings.last, settings) : null;
  }

  /** What the chat box shows as chips. */
  get attachments(): readonly DraftAttachment[] {
    return this.#attachments;
  }

  /** Every attached file is checked and PASS, or FLAG and confirmed: none is being checked, none is REJECT. */
  get attachmentsReady(): boolean {
    return this.#attachments.every(({ verdict: v, busy }) => v !== null && !busy && (v.verdict === "PASS" || (v.verdict === "FLAG" && v.confirmed === true)));
  }

  /** A turn is running and Stop can end it. */
  get canStop(): boolean {
    return this.#stop !== null;
  }

  /** The model is working on a reply: the chat shows a waiting bubble in its place. */
  get replying(): boolean {
    return this.busy && this.status === REPLYING;
  }

  /** Stop was pressed and the turn is ending (a tool call already running finishes first). */
  get stopping(): boolean {
    return this.#stop?.signal.aborted === true;
  }

  /** The Stop button: the turn ends, leaves the conversation, and what it set up is withdrawn. */
  stop(): void {
    if (!this.#stop || this.#stop.signal.aborted) return;
    this.#stop.abort();
    this.status = "Stopping";
    this.changes.notify();
  }

  get composerLocked(): boolean {
    return this.choiceGate.locksComposer || this.#s.mcp !== null || this.ended;
  }

  /** The open chat has chats.max_blocked_messages blocked messages: it takes no more (counted from its saved entries, so a reload keeps it). */
  get ended(): boolean {
    return this.#entries.filter((e) => e.kind === "user" && e.status === "blocked").length >= MAX_BLOCKED_MESSAGES;
  }

  /** Every save of the open chat so far has been answered (tests, and deleting a chat). */
  saved(): Promise<void> {
    return this.#saving;
  }

  // ---- What the chat shows ----

  #refresh(): void {
    const after = (id: string | null) => this.#transient.filter((t) => t.after === id).map((t) => t.item);
    const out: ChatItem[] = after(null);
    for (const e of this.#entries) {
      for (const v of buildChatView([e])) {
        out.push(v.kind === "user" && v.retry && this.#privateFailed.has(v.id) ? { ...v, direct: true } : v);
      }
      out.push(...after(e.id));
    }
    this.items = out;
    this.changes.notify();
  }

  #push(item: TransientItem): void {
    this.#transient.push({ after: this.#entries.at(-1)?.id ?? null, item: { ...item, id: `t${this.#nextId++}` } as ChatItem });
    this.#refresh();
  }

  #update(id: string, change: Partial<TransientItem>): void {
    this.#transient = this.#transient.map((t) => (t.item.id === id ? { ...t, item: { ...t.item, ...change } as ChatItem } : t));
    this.#refresh();
  }

  /** A notice from the app (`who` "Error" is an error), saved with the chat. */
  append(who: string, text: string): void {
    this.#notice(who === "Error" ? "error" : "info", text);
  }

  #notice(type: EthpsEntry["type"], text: string): void {
    this.#put({ id: newId(), turnId: this.#turn?.turnId ?? newId(), at: Date.now(), kind: "ethps", type, text });
  }

  // ---- Saved chats ----

  /** Shows the entry (new, or replacing the one with its id) and saves it. */
  #put(entry: Entry): void {
    const i = this.#entries.findIndex((e) => e.id === entry.id);
    this.#entries = i < 0 ? [...this.#entries, entry] : this.#entries.map((e, k) => (k === i ? entry : e));
    const created = this.#created;
    this.#created = true;
    const title = this.session.renamed ? this.session.title : chatTitle(this.#entries);
    const retitle = created && title !== this.session.title;
    this.session = { ...this.session, title };
    const { id } = this.session;
    const { store } = this.#s.sessions;
    const model = this.#model;
    this.#queue(async () => {
      if (!created) {
        await store.create(id, title);
        if (model) await store.update(id, { model });
      } else if (retitle) await store.update(id, { title });
      await store.putEntry(id, entry);
    });
    store.setCurrent(id);
    this.#refresh();
  }

  /** Saves run one after another, in order. A failure is said once per chat; the chat goes on unsaved. */
  #queue(save: () => Promise<void>): void {
    const id = this.session.id;
    this.#saving = this.#saving
      .then(save)
      .then(
        () => this.#s.sessions.changes.notify(),
        (error: unknown) => {
          if (this.#unsavedShown || id !== this.session.id) return;
          this.#unsavedShown = true;
          const why = error instanceof Error && error.message ? ` ${error.message}` : "";
          this.#push({ kind: "unsaved", text: `This chat could not be saved, so it will be gone after a reload.${why}` });
        },
      );
  }

  /** A new or reopened chat starts with a fresh record: values from another chat are asked for again (`open` then replays its own). */
  #reset(): void {
    const { intentLayer, automation, typedMessages } = this.#s;
    intentLayer.reset();
    this.#s.core.registry?.setDocumentScope([]);
    typedMessages.reset();
    automation?.guard.reset();
    this.choiceGate.clear();
    this.#entries = [];
    this.#transient = [];
    this.#created = false;
    this.#unsavedShown = false;
    this.#held = null;
    this.#attachments = [];
    this.#draftPasted = false; // the chat box is emptied with it (ChatView)
    this.#draftPastes = [];
    this.turns = [];
    this.modelNotice = null;
  }

  /** Opens a saved chat from the chat server. */
  async open(id: string): Promise<void> {
    if (this.busy) return;
    const opening = ++this.#opening;
    const { store, changes } = this.#s.sessions;
    let saved;
    try {
      await this.#saving; // the open chat's last saves first: its turns are read back with their final status
      saved = await store.get(id);
    } catch {
      if (opening !== this.#opening) return;
      // Gone (deleted, or the oldest past chats.max_chats) or unreachable: the page starts a new chat.
      if (store.current() === id) store.setCurrent(null);
      return;
    }
    if (opening !== this.#opening || this.busy) return;
    this.#reset();
    // Its earlier messages go back to the model and may hold outside content: no automatic payments in it.
    this.#s.automation?.guard.taint("an earlier chat that was reopened");
    this.session = { id: saved.id, title: saved.title, renamed: saved.renamed };
    this.#setOpenModel(refOf(saved.model) ? saved.model! : null);
    this.#entries = saved.entries;
    // Its finished turns count for its proposals again, as when they ran.
    replayIntent(saved.entries, this.#s.intentLayer, this.#s.typedMessages);
    this.#created = true;
    store.setCurrent(saved.id);
    changes.notify();
    this.#refresh();
    this.#settleCards(); // cards that ended while the chat was closed, or before a reload
    this.#askAgain();
  }

  /**
   * A reopened chat's questions (ask_clarification), each after its turn: answered ones greyed with the answer the
   * next message gave, one line per question; the last turn's still open.
   */
  #askAgain(): void {
    const users = this.#entries.filter((e): e is UserEntry => e.kind === "user");
    users.forEach((user, n) => {
      if (user.status !== "ok") return;
      const rows = this.#entries
        .flatMap((e) => (e.kind === "assistant" && e.turnId === user.turnId ? (e.toolCalls ?? []) : []))
        .flatMap((c) => askRowsFrom(c.name, c.result))
        .map((r, i) => ({ ...r, key: `ask-${i}` }));
      if (!rows.length) return;
      const next = users[n + 1];
      if (!next) return this.#showChoices(rows);
      const lines = parseUserText(next.redacted).flatMap((p) => (p.kind === "choice" ? [p.text] : []))[0]?.split("\n") ?? [];
      const answered = lines.length === rows.length;
      const picked = answered ? Object.fromEntries(rows.map((r, i) => [r.key, lines[i]!])) : {};
      const typed = answered ? rows.filter((r) => !r.choices.some((c) => c.reply === picked[r.key])).map((r) => r.key) : [];
      const after = [...this.#entries].reverse().find((e) => e.turnId === user.turnId)!.id;
      const item = { kind: "choices", id: `t${this.#nextId++}`, group: `choices-${++this.#choiceGroups}`, rows, picked, typed, calls: [], disabled: true } as const;
      this.#transient.push({ after, item });
    });
    this.#refresh();
  }

  newChat(): void {
    if (this.busy) return;
    this.#opening++;
    this.#reset(); // only a new chat, started by the user, turns automatic payments back on
    this.session = blank();
    this.#setOpenModel(this.#lastPicked());
    this.#s.sessions.store.setCurrent(null);
    this.#s.sessions.changes.notify();
    this.#refresh();
  }

  async rename(id: string, text: string): Promise<void> {
    const title = cleanTitle(text);
    if (!title) return;
    if (id === this.session.id) this.session = { ...this.session, title, renamed: true };
    try {
      await this.#s.sessions.store.update(id, { title, renamed: true });
    } catch {
      // The list keeps the old name; the next save of the open chat sends the new one.
    }
    this.#s.sessions.changes.notify();
    this.changes.notify();
  }

  /** Deletes a chat with its documents and the messages that read them (general.db on the chat server). */
  async delete(id: string): Promise<void> {
    if (this.busy) return;
    if (id === this.session.id) {
      await this.#saving;
      this.newChat();
    }
    try {
      await this.#s.sessions.store.remove(id);
    } catch {
      // Still listed: the user can try again.
    }
    this.#s.sessions.changes.notify();
  }

  // ---- Debug log (debug mode only) ----

  #debug(entry: FlowEvent): void {
    if (this.#s.debug.enabled && this.busy) this.#turnEvents.push(entry);
  }

  #recordTurn(at: number): void {
    const record = buildTurnRecord(this.#turnEvents, at);
    this.#turnEvents = [];
    if (!record) return;
    this.turns = [...this.turns, record];
    const log = this.#s.turnLog;
    const id = this.session.id;
    if (log) this.#savingTurns = this.#savingTurns.then(() => log.save(id, record)).catch(() => {});
  }

  /** Debug mode only: the open chat's turns from .ethps-local/turns, once earlier saves have landed. */
  async loadTurns(): Promise<void> {
    const log = this.#s.turnLog;
    if (!this.#s.debug.enabled || !log) return;
    const id = this.session.id;
    await this.#savingTurns;
    try {
      const turns = await log.load(id);
      if (id !== this.session.id || this.busy) return;
      this.turns = turns;
      this.changes.notify();
    } catch {
      // The tab keeps what this page load recorded.
    }
  }

  // ---- What a turn leaves in the chat ----

  /** The access layer's warnings in a tool result, shown whatever the model (or Claude) says. */
  showToolWarnings(tool: string, result: { ok: boolean; result?: unknown; error?: { message?: unknown } }): void {
    const refused = limitToolRefusal(tool, result);
    if (refused) this.#notice("info", `No limit order was made: ${refused}`);
    if (!result.ok || typeof result.result !== "object" || result.result === null) return;
    const line = tool === "check_address" ? addressCheckLine(result.result) : tool === "get_wallet_info" ? walletWarningLine(result.result) : null;
    if (!line) return;
    this.#notice("warning", line);
    if (tool === "get_wallet_info") this.#s.wallet.changes.notify();
  }

  /** The answer card; the chat box stays locked until it is answered (a single Pay offer leaves it free). */
  #showChoices(rows: readonly QuestionRow[], calls: readonly ProposalCall[] = []): void {
    const group = `choices-${++this.#choiceGroups}`;
    this.choiceGate.open(group, { lock: !(rows.length === 1 && isSinglePayKind(rows[0]!.kind)) });
    this.#push({ kind: "choices", group, rows, picked: {}, typed: [], calls });
  }

  /** What a question card asked, saved with its turn for the model's later turns (questionNote, #553). */
  #noteQuestion(turnId: string, rows: readonly QuestionRow[]): void {
    const text = questionNote(rows);
    if (text) this.#put({ id: newId(), turnId, at: Date.now(), kind: "ethps", type: "question", text });
  }

  #disableChoices(): void {
    this.#transient = this.#transient.map((t) => (t.item.kind === "choices" && !t.item.disabled ? { ...t, item: { ...t.item, disabled: true } } : t));
  }

  /** A card the turn leaves in the chat: saved, so it comes back with the chat; its state is read live. */
  #addCard(card: CardKind, ref: string, text: string, note?: string, claims: readonly string[] = []): void {
    this.#cardChats.set(ref, this.session.id);
    this.#put({
      id: newId(), turnId: this.#turn?.turnId ?? newId(), at: Date.now(), kind: "card", card, ref, text,
      ...(note ? { note } : {}), ...(claims.length ? { claims: [...claims] } : {}),
    });
  }

  /** A transfer card's review, or null once its record is gone. */
  #review(id: string): TransferReview | null {
    try {
      return this.#s.core.controller?.getReview(id) ?? null;
    } catch {
      return null;
    }
  }

  #transferCard(id: string): void {
    let review: TransferReview;
    try {
      review = this.#s.core.controller!.getReview(id);
    } catch {
      return;
    }
    const what = reviewSummary(review);
    const failed = review.checks.find((c) => c.status === "fail")?.message;
    const text = review.state === "rejected_by_checks" ? `blocked ${what}.${failed ? ` ${failed}` : ""} Nothing was sent.` : `checked ${what}.`;
    const claim = this.#s.core.controller!.claimOf(id);
    this.#addCard("transfer", id, text, review.execution?.mode === "manual" ? review.execution.reasons[0] : undefined, claim !== undefined ? [claim] : []);
  }

  #limitCard(id: string): void {
    const r = this.#s.core.limits?.list().find((x) => x.id === id);
    if (r) this.#addCard("limit", id, `prepared a limit order to ${summaryOf(r)}.`);
  }

  #walletCard(id: string): void {
    const view = this.#s.core.automations?.requests().find((r) => r.requestId === id);
    if (view) this.#addCard("wallet", id, `prepared a wallet request: ${view.title}.`, undefined, this.#s.core.automations!.claimsOf(id));
  }

  /** Saves the final state of the open chat's cards, so it is still shown once the record is gone. */
  #settleCards(): void {
    for (const e of this.#entries) {
      if (e.kind !== "card") continue;
      const status = cardStatus(e, this.#s.core);
      if (status?.kind === "final" && status.line !== e.outcome) this.#put({ ...e, outcome: status.line });
    }
    this.changes.notify();
  }

  /**
   * revoke_proposal: withdraws a card of the open chat that still waits for the user (or is due to be paid
   * automatically). Nothing is sent. Returns the card's new line.
   */
  async revokeCard(id: string): Promise<{ withdrawn: true; card: string }> {
    const entry = this.#entries.find((e): e is CardEntry => e.kind === "card" && e.ref === id);
    if (!entry) throw new AccessLayerError("NOT_IN_THIS_CHAT", "There is no card with this id in this chat, so nothing was withdrawn. Use an id from a [card <id>] line of this chat.");
    const { core } = this.#s;
    const line = () => cardLine(entry, cardStatus(entry, core));
    const waiting = () => ["waiting", "automatic"].includes(cardStatus(entry, core)?.kind ?? "");
    if (!waiting()) {
      throw new AccessLayerError("INVALID_STATE", `This card no longer waits for the user, so it was not withdrawn. Tell the user what it says: ${line()}`);
    }
    if ((await this.#askedToWithdraw(entry)) === false) {
      // error-message-ok: for the model only (revoke_proposal); the card itself is unchanged
      throw new AccessLayerError("CONFIRMATION_REQUIRED", "The user's messages do not clearly ask to withdraw this card, so it was not withdrawn. Ask the user whether to withdraw it.");
    }
    if (!waiting()) {
      throw new AccessLayerError("INVALID_STATE", `This card no longer waits for the user, so it was not withdrawn. Tell the user what it says: ${line()}`);
    }
    if (entry.card === "transfer") core.controller!.withdrawAtUserRequest(id);
    else if (entry.card === "limit") core.limits!.dismiss(id);
    else core.automations!.dismiss(id);
    return { withdrawn: true, card: line() };
  }

  /**
   * intent-v13's judge: did the user ask to withdraw this card? It reads what the user typed and pasted,
   * from the message the card was made for to now. Null when it could not say (no judge, or it failed): withdrawing
   * never sends anything, so the card is withdrawn then.
   */
  async #askedToWithdraw(card: CardEntry): Promise<boolean | null> {
    const judge = this.#s.judge;
    if (!judge) return null;
    const from = this.#entries.findIndex((e) => e.turnId === card.turnId);
    const messages = this.#entries
      .slice(Math.max(0, from))
      .filter((e): e is UserEntry => e.kind === "user" && ["ok", "local", "running"].includes(e.status))
      .map((e) => {
        const m = userMessage(e);
        return judgeText({ parts: m.parts ?? [{ text: m.typed, origin: "typed" }] });
      })
      .filter((t) => t !== "")
      .slice(-12);
    if (!messages.length) return false;
    const withdraw = card.text.replace(/^(?:checked|prepared|blocked)\s+/, "").replace(/\.$/, "").slice(0, 500);
    const answer = await judge({ messages, withdraw }).catch(() => null);
    return answer === null ? null : judgeSaysYes(answer);
  }

  /** True when one of these cards is in another chat than the open one (its window waits for that chat). */
  inOtherChat(refs: readonly string[]): boolean {
    return refs.some((ref) => {
      const chat = this.#cardChats.get(ref);
      return chat !== undefined && chat !== this.session.id;
    });
  }

  #showPause(pause: ProposalPause): void {
    if (!pause.paused) {
      this.#pauseShown = false;
      return;
    }
    if (this.#pauseShown) return;
    this.#pauseShown = true;
    this.#push({ kind: "pause", max: pause.max ?? null });
  }

  #appendVerdict(v: PanelVerdict): void {
    // A document or web page is outside content: automatic payments stop for this chat.
    this.#s.automation?.guard.taint(v.kind === "link" ? "a web page" : "a document");
    this.#liveDocuments.set(v.documentId, v);
    this.#push({ kind: "document", verdict: storedVerdict(v), documentId: v.documentId });
  }

  // ---- User actions ----

  #setAttachment(key: string, change: Partial<Pick<DraftAttachment, "verdict" | "busy">>): void {
    this.#attachments = this.#attachments.map((a) => (a.key === key ? { ...a, ...change } : a));
    this.changes.notify();
  }

  /**
   * Attaches PDFs or pictures to the chat box and checks them one after another (the reader takes few at once).
   * True when some were left out past MAX_ATTACHMENTS. A reader error removes the files not yet checked.
   */
  async attach(files: readonly File[]): Promise<boolean> {
    if (this.#s.mcp || this.ended || this.busy) return false;
    const fresh = files.filter((f, i) => files.findIndex((o) => sameFile(o, f)) === i && !this.#attachments.some((a) => sameFile(a.file, f)));
    const added = fresh.slice(0, Math.max(0, MAX_ATTACHMENTS - this.#attachments.length)).map((file): DraftAttachment => ({ key: newId(), file, verdict: null }));
    const leftOut = fresh.length > added.length;
    if (!added.length) return leftOut;
    this.#attachments = [...this.#attachments, ...added];
    // Busy: the open chat cannot change while its files are checked.
    this.busy = true;
    const chatId = this.session.id;
    try {
      for (const [i, a] of added.entries()) {
        if (!this.#attachments.some((x) => x.key === a.key)) continue; // removed before its check
        this.setStatus(added.length > 1 ? `Checking document ${i + 1} of ${added.length}` : "Checking the document");
        let verdict: PanelVerdict;
        try {
          verdict = await this.#s.documents.upload(a.file, chatId);
        } catch (error) {
          if (this.session.id !== chatId) break;
          const unchecked = new Set(added.slice(i).map((x) => x.key));
          this.#attachments = this.#attachments.filter((x) => !unchecked.has(x.key));
          this.#notice("error", error instanceof Error && error.message ? error.message : "The upload failed. Try uploading the document again.");
          break;
        }
        if (this.session.id !== chatId) break;
        this.#setAttachment(a.key, { verdict });
      }
    } finally {
      this.busy = false;
      this.setStatus("");
    }
    return leftOut;
  }

  /** Remove on a chip; not while that file is being checked. */
  detach(key: string): void {
    const a = this.#attachments.find((x) => x.key === key);
    if (!a || (a.verdict === null && this.busy)) return;
    this.#attachments = this.#attachments.filter((x) => x !== a);
    this.changes.notify();
  }

  /** "Continue anyway" on a flagged file in the chat box. */
  async continueAttachment(key: string): Promise<void> {
    const v = this.#attachments.find((x) => x.key === key)?.verdict;
    if (!v || v.verdict !== "FLAG" || v.confirmed) return;
    const chatId = this.session.id;
    this.#setAttachment(key, { busy: true });
    const updated = await this.#s.documents.confirm(v.documentId);
    if (this.session.id !== chatId) return; // the chat changed: its files are gone
    if (updated === "expired") {
      this.#attachments = this.#attachments.filter((x) => x.key !== key);
      this.#notice("warning", DOCUMENT_EXPIRED);
    } else if (updated) {
      this.#liveDocuments.set(updated.documentId, updated);
      this.#setAttachment(key, { verdict: { ...updated }, busy: false });
    } else this.#setAttachment(key, { busy: false });
    this.changes.notify();
  }

  /**
   * Send in the chat box: the files' cards go to the chat (and stop automatic payments), then the message
   * goes with them; with no text it is the files alone. The files leave the box at once, so a second Enter
   * sends nothing.
   */
  sendDraft(text: string): void {
    if (this.#s.mcp || this.ended || this.busy || (!text && !this.#attachments.length) || !this.attachmentsReady) return;
    const files = this.#attachments.map((a) => a.verdict!);
    this.#attachments = [];
    for (const v of files) this.#appendVerdict(v);
    void this.send(text, "typed", undefined, undefined, files);
  }

  /** "Continue anyway" on a flagged link checked in this page load; with no message waiting it is only marked. */
  async continueDocument(itemId: string, documentId: string): Promise<void> {
    if (!this.#liveDocuments.has(documentId)) return;
    this.#update(itemId, { busy: true });
    const updated = await this.#s.documents.confirm(documentId);
    if (updated === "expired") return this.#notice("warning", DOCUMENT_EXPIRED); // stays disabled
    if (!updated) return this.#update(itemId, { busy: false });
    this.#liveDocuments.set(documentId, updated);
    this.#update(itemId, { verdict: storedVerdict(updated), busy: false });
    const held = this.#held;
    if (!held?.waitingFor.has(documentId)) return this.#notice("info", CONTINUED_FOR_NEXT);
    held.waitingFor.delete(documentId);
    if (held.waitingFor.size) return; // another link in the message still waits
    this.#held = null;
    await this.send(held.text, held.origin, held, held.choice);
  }

  #card(itemId: string, group: string): Extract<TransientItem, { kind: "choices" }> | null {
    const item = this.#transient.find((t) => t.item.id === itemId)?.item;
    return !this.busy && item?.kind === "choices" && item.group === group && this.choiceGate.holds(group) ? item : null;
  }

  /** A row's button. Once every row has its answer, they go together as the user's next message. */
  choose(itemId: string, group: string, rowKey: string, reply: string): void {
    const item = this.#card(itemId, group);
    const row = item?.rows.find((r) => r.key === rowKey);
    if (!item || !row) return;
    this.#answerRow(itemId, item, row, reply, false);
  }

  /** A row's typed answer, checked first: the problem to show, or null when it was taken. */
  answerTyped(itemId: string, group: string, rowKey: string, text: string): string | null {
    const item = this.#card(itemId, group);
    const row = item?.rows.find((r) => r.key === rowKey);
    if (!item || !row?.input) return "This question is closed. Type your answer in the chat box instead.";
    const typed = text.replace(/\s+/g, " ").trim();
    if (!typed) return "Type your answer first.";
    if (typed.length > (row.kind === "ask" ? ASK_ANSWER_MAX : 60)) return "That is too long for this answer. Type just the value.";
    if (row.input === "amount") {
      if (!/\d/.test(typed)) return "Type the amount as a number with its unit, for example 0.05 ETH.";
      if (unclearAmountQuestions(`send ${typed}`, this.#readingContext()).length) return "That can still be read more than one way. Write it with a dot as the decimal point, for example 0.05 ETH.";
    }
    this.#answerRow(itemId, item, row, row.kind === "amount" && row.subject ? clarifiedAmount(row.subject, typed) : typed, true);
    return null;
  }

  #answerRow(itemId: string, item: Extract<TransientItem, { kind: "choices" }>, row: QuestionRow, reply: string, typed: boolean): void {
    const picked: Record<string, string> = { ...item.picked, [row.key]: reply };
    const typedRows = [...item.typed.filter((k) => k !== row.key), ...(typed ? [row.key] : [])];
    this.#update(itemId, { picked, typed: typedRows });
    if (!item.rows.every((r) => picked[r.key] !== undefined) || !this.choiceGate.close(item.group)) return;
    const text = item.rows.map((r) => picked[r.key]).join("\n");
    const kind = item.rows.length === 1 ? item.rows[0]!.kind : "answers";
    // A payment from a document's candidates: its values came from the document, so they stay outside content. An
    // answer clicked on the assistant's own question counts as typed, unless a value in it came from pasted text or a
    // document of this chat: then it keeps that source.
    const outside = (r: QuestionRow) => r.kind === "ask" && !typedRows.includes(r.key) && this.#s.intentLayer.outsideSourced?.(picked[r.key]!, this.#readingContext()) === true;
    const origin = item.rows.some((r) => isDocumentKind(r.kind) || outside(r)) ? "pasted" : "typed";
    const again = reproposal(item.rows, picked, typedRows, item.calls, NETWORK.currencySymbol);
    const note = pickNote(item.rows, picked, typedRows);
    void this.send(text, origin, undefined, { kind, text, ...(note ? { note } : {}) }, undefined, again ?? undefined);
  }

  /** None of these (or Not now): the card closes and the chat box is free for the user's own words. */
  chooseNone(itemId: string, group: string): void {
    if (!this.#card(itemId, group) || !this.choiceGate.close(group)) return;
    this.#disableChoices();
    this.#update(itemId, { none: true });
  }

  /** What the intent layer reads amounts with, for the questions the page asks before any model runs. */
  #readingContext() {
    return { addressBook: this.#s.addressBook, nativeSymbol: NETWORK.currencySymbol, assetLabels: TOKENS.map((t) => t.symbol) };
  }

  /**
   * "Send without hiding my address" on a message the private connection could not send: it goes again as a
   * new message, and only that turn may go directly (#260). The page then says it went directly.
   */
  sendDirectly(entryId: string): void {
    if (this.busy || !this.#privateFailed.has(entryId)) return;
    this.#directNext = true;
    this.retry(entryId);
    this.#directNext = false; // retry() started the turn (or refused): never left for a later message
  }

  /** Retry on a message that was not sent: it goes again as a new message. */
  retry(entryId: string): void {
    const entry = this.#entries.find((e) => e.id === entryId);
    if (this.busy || entry?.kind !== "user" || entry.status !== "failed") return;
    const pieces = parseUserText(entry.redacted);
    const choice = pieces.find((p) => p.kind === "choice");
    if (choice && "text" in choice) return void this.send(choice.text, "typed", undefined, { kind: "amount", text: choice.text });
    const sent = sentDraft(entry);
    this.setDraftPaste(sent); // its pasted parts stay pasted
    // Its documents go again, except links in its text: those are checked again.
    const files = pieces.flatMap((p) => (p.kind === "document" || p.kind === "link" ? [this.#liveDocuments.get(p.id)] : [])).filter((v): v is PanelVerdict => v !== undefined && (v.kind === "file" || !sent.text.includes(v.label)));
    void this.send(sent.text, "typed", undefined, undefined, files);
  }

  /**
   * The open chat's sent messages as the chat box had them, oldest first, for its Up/Down history:
   * read from the saved entries, so they survive a reload and never come from another chat.
   */
  sentMessages(): { text: string; pasted: boolean; pastes: string[] }[] {
    const out: { text: string; pasted: boolean; pastes: string[] }[] = [];
    for (const e of this.#entries) {
      if (e.kind !== "user" || e.origin === "pasted" || parseUserText(e.redacted).some((p) => p.kind === "choice")) continue;
      const sent = sentDraft(e);
      if (sent.text && out.at(-1)?.text !== sent.text) out.push(sent);
    }
    return out;
  }

  /** The line under the chat box (MCP mode: the bridge's state). */
  setStatus(text: string): void {
    this.status = text;
    this.changes.notify();
  }

  /** A limit-order card a blocked turn made; withdrawn only while it still waits. */
  #withdrawLimit(id: string): boolean {
    const limits = this.#s.core.limits;
    try {
      return limits?.get(id).state === "awaiting_user_approval" && limits.dismiss(id).state === "cancelled";
    } catch {
      return false;
    }
  }

  /** The box received pasted text: that part of the next message is someone else's words. */
  markPasted(text = ""): void {
    this.#draftPasted = true;
    this.#draftPastes.push(text);
  }

  /** What was pasted into the box since the last message. */
  get draftPaste(): { pasted: boolean; pastes: string[] } {
    return { pasted: this.#draftPasted, pastes: [...this.#draftPastes] };
  }

  /** The box now holds another draft (a recalled message, or the one the user came back to): its pasted parts replace the old ones. */
  setDraftPaste(paste: { pasted: boolean; pastes: readonly string[] }): void {
    this.#draftPasted = paste.pasted;
    this.#draftPastes = [...paste.pastes];
  }

  resumeProposals(): void {
    const controller = this.#s.core.controller;
    if (!controller?.proposalPause().paused) return; // only this trusted page can lift it
    controller.resumeProposals();
    this.#notice("info", "You let the assistant propose transfers again.");
  }

  cancelTransfer(id: string): void {
    try {
      this.#s.core.controller?.cancel(id);
    } catch (error) {
      this.#notice("error", toErrorInfo(error).message);
    }
  }

  // ---- A turn ----

  /**
   * Hashes this chat's tool results reported: public, so the user may repeat them. The chat server's save check and
   * input guardrail allow the same ones; any other 64 hex is still a possible key.
   */
  #reportedHashes(): Set<string> {
    const found = new Set<string>();
    for (const e of this.#entries) if (e.kind === "assistant") for (const c of e.toolCalls ?? []) collectPublicHashes([c.result, c.forModel], found);
    return found;
  }

  /**
   * The connected wallet's own key or recovery phrase in this message, written in any way or completed by it after
   * earlier messages (own-secret.ts): those are compared with the wallet's address, not judged by their shape.
   */
  async #walletSecret(text: string): Promise<SecretKind | null> {
    const account = await this.#s.core.walletAdapter?.getAccount().catch(() => null);
    if (!account) return null;
    const earlier = this.#entries.flatMap((e) => (e.kind === "user" ? [e.redacted] : []));
    return ownSecret(earlier, text, [account]);
  }

  /** The user's message as saved and shown: keys and seed phrases removed, attachments as tags. */
  #redacted(text: string, choice: Choice | undefined, attachments: readonly Attachment[] = []): string {
    const clean = redactSecrets(text, this.#reportedHashes());
    return choice ? buildUserText("", [], attachments, { kind: choice.kind, text: clean }) : buildUserText(clean, [], attachments);
  }

  /**
   * The user's message, saved before anything else checks it: never sent as is. `parts`: its text split
   * into typed and pasted, saved as ranges, which line up with the saved text (escapeTags keeps every
   * length); if redaction changed the text, all of it counts as pasted.
   */
  #addUser(text: string, choice: Choice | undefined, status: UserStatus, pasted: { origin: "typed" | "pasted"; parts: readonly MessagePart[] | null }, attachments: readonly Attachment[] = []): UserEntry {
    const ranges: PastedRange[] | null = !pasted.parts || choice ? null : redactSecrets(text) === text ? pastedRangesOf(pasted.parts) : [[0, text.length]];
    const entry: UserEntry = {
      id: newId(), turnId: newId(), at: Date.now(), kind: "user", redacted: this.#redacted(text, choice, attachments), status,
      ...(pasted.origin === "pasted" ? { origin: "pasted" as const } : {}), ...(ranges ? { draftPasted: true as const, pastedRanges: ranges } : {}),
    };
    this.#put(entry);
    return entry;
  }

  #setUser(id: string, change: Partial<Pick<UserEntry, "redacted" | "status" | "reason">>): void {
    const current = this.#entries.find((e): e is UserEntry => e.id === id && e.kind === "user");
    if (!current) return;
    const next: UserEntry = { ...current, ...change };
    if (change.status && !change.reason) delete next.reason;
    this.#put(next);
  }

  /** Each part of the running turn becomes, or updates, one of its entries. */
  #record(event: TurnEvent): void {
    const turn = this.#turn;
    if (!turn) return;
    if (event.kind === "user") return; // already saved as the user entry, which is what the model gets
    if (event.kind === "result") {
      if (!turn.calls) return;
      turn.calls = { ...turn.calls, toolCalls: (turn.calls.toolCalls ?? []).map((c) => (c.id === event.callId ? { ...c, ok: event.ok, result: event.result, forModel: event.forModel } : c)) };
      return this.#put(turn.calls);
    }
    const step = event.step;
    const base = { id: newId(), turnId: turn.turnId, at: Date.now(), kind: "assistant" as const, by: event.by };
    const extra = { ...(step?.reasoning ? { reasoning: step.reasoning } : {}), ...(step?.incomplete ? { incomplete: step.incomplete } : {}) };
    if (event.kind === "calls") {
      const words = step && !step.server_text && step.text ? { text: step.text } : {};
      turn.calls = { ...base, action: "tool_call", ...words, ...extra, toolCalls: event.calls.map((c) => ({ id: c.id, name: c.name, args: c.arguments })) };
      return this.#put(turn.calls);
    }
    turn.final = { ...base, action: "final", text: event.text, ...extra };
    this.#put(turn.final);
  }

  /**
   * One user message, typed in the box or picked from the answer buttons. `resumed`: a message held
   * for its flagged links, sent now that the user pressed Continue anyway (already shown and checked).
   * `files`: the checked files it was sent with, PASS or a confirmed FLAG; only a typed link can hold it.
   */
  async send(text: string, origin: "typed" | "pasted" = "typed", resumed?: HeldTurn, choice?: Choice, files: readonly PanelVerdict[] = [], again?: ProposalCall): Promise<void> {
    const s = this.#s;
    if (s.mcp) return; // MCP mode: the user chats with Claude Code; this page's chat is off
    if (this.ended) return; // the chat box is locked; Retry, answer buttons and Continue anyway stop here too
    // The secret checker runs before anything keeps the text: a prompt with a secret is shown as a red
    // error only (#push, not #put), so it is never saved, sent to the server or remembered.
    const secret = findSecret(text, this.#reportedHashes());
    if (secret) {
      this.#draftPasted = false;
      this.#draftPastes = [];
      return this.#push({ kind: "secret", text: secretBlockedMessage(secret) });
    }
    // What the caller set for this message is taken now, before the wallet check below waits: the OK to send it
    // directly, what was pasted into the box for it, and busy, so nothing else starts meanwhile. Text pasted into
    // the box during the wait belongs to the next message.
    // A held message keeps the user's OK it was sent with; anything else needs a fresh click.
    const direct = resumed ? resumed.direct : this.#directNext;
    this.#directNext = false;
    const draftPasted = !resumed && this.#draftPasted;
    const draftPastes = this.#draftPastes;
    if (!resumed) {
      this.#draftPasted = false;
      this.#draftPastes = [];
    }
    this.busy = true;
    this.changes.notify();
    const own = await this.#walletSecret(text);
    if (own) {
      this.busy = false;
      return this.#push({ kind: "secret", text: secretBlockedMessage(own) });
    }
    if (!resumed) this.#held = null; // a new message goes on without the links still waiting
    this.modelNotice = null; // said once: this message goes to the new model
    const stop = new AbortController();
    this.#stop = stop;
    s.documents.latestUserRequest = text;
    s.openChat.id = this.session.id;
    // Text pasted into the box (an email, a chat message) is someone else's words, like a picked document
    // answer, so the intent layer gets it as pasted parts: an address in it never counts as typed. A held
    // message keeps the parts it had when it was first sent.
    const pastedText: readonly MessagePart[] | null = draftPasted && origin === "typed" ? pastedParts(text, draftPastes) : null;
    if (!resumed) {
      if (draftPasted) s.automation?.guard.taint("pasted text");
      // A limit order's amount and price must be the user's own: a message with pasted text does not count as typed.
      s.typedMessages.add(text, origin === "pasted" || draftPasted);
    }
    this.#disableChoices();
    this.choiceGate.clear();
    const userId = resumed ? resumed.userId : this.#addUser(text, choice, "running", { origin, parts: pastedText }).id;
    if (resumed) this.#setUser(userId, { status: "running" });
    const turnId = this.#entries.find((e) => e.id === userId)!.turnId;
    // What the user picked on a card, kept with this turn for the model's later turns (#553).
    if (!resumed && choice?.note) this.#put({ id: newId(), turnId, at: Date.now(), kind: "ethps", type: "pick", text: choice.note });
    const turnState: Turn = { turnId, userId, calls: null, final: null };
    this.#turn = turnState;
    this.status = REPLYING;
    this.#turnEvents = [];
    const turnAt = Date.now();
    let attached: PanelVerdict[] = [];
    let status: UserStatus = "failed";
    let reason: string | undefined;
    try {
      const registry = s.core.registry;
      const waiting: string[] = [];
      const own = resumed ? [...resumed.attachments] : [...files];
      // Why a link could not be opened privately; "not working" wins over "could not reach that site".
      let privateLink: string | null = null;
      const checked = new Set<string>();
      for (const result of resumed ? [] : await s.documents.submitTypedLinks(text, this.session.id, direct)) {
        if (isPrivateLinkFailure(result)) privateLink = privateLink === PRIVATE_LINK_NOT_OPENED ? privateLink : result;
        else if (typeof result === "string") this.#notice("info", result);
        else {
          checked.add(result.documentId);
          this.#appendVerdict(result);
          if (result.verdict !== "REJECT") own.push(result);
          if (result.verdict === "FLAG" && !result.confirmed) waiting.push(result.documentId);
        }
      }
      if (privateLink) {
        // Not sent without its link. With the private connection down: Retry, or "Send without hiding my address"
        // for the message and its links (#260). When it works but the site refused it, the user pastes the page's
        // text instead: no offer to open the site from their own address.
        // This message's links are checked again when it goes again; its own files are saved on its entry, so
        // retry() sends them with it.
        const files = own.filter((v) => !checked.has(v.documentId)).map((v): Attachment => (v.kind === "link" ? { kind: "link", id: v.documentId, url: v.label } : { kind: "document", id: v.documentId, name: v.label }));
        if (files.length) this.#setUser(userId, { redacted: this.#redacted(text, choice, files) });
        if (privateLink === PRIVATE_LINK_NOT_OPENED) {
          this.#privateFailed.add(userId);
          directRelay.onDown.forEach((tell) => tell());
        }
        [status, reason] = ["failed", privateLink];
        return;
      }
      if (waiting.length) {
        // Sent now, the turn would run without the page and the assistant would say it cannot read it.
        this.#held = { text, origin, choice, userId, waitingFor: new Set(waiting), attachments: own, direct };
        [status, reason] = ["blocked", HELD_FOR_LINK];
        return;
      }
      // Only this message's own files and links: a document never goes with another message.
      const readable = new Set(readableAttachmentIds(own));
      attached = own.filter((v) => readable.has(v.documentId));
      if (stop.signal.aborted) throw new TurnStoppedError();
      // Each attached document or link goes as a tag; the chat server adds its text for the model.
      const attachments = attached.map((v): Attachment => (v.kind === "link" ? { kind: "link", id: v.documentId, url: v.label } : { kind: "document", id: v.documentId, name: v.label }));
      if (attachments.length) this.#setUser(userId, { redacted: this.#redacted(text, choice, attachments) });
      // Built from the saved entry, as a reopened chat's replay builds it (replayIntent).
      const entry = this.#entries.find((e): e is UserEntry => e.id === userId && e.kind === "user")!;
      const saved = userMessage(entry);
      const modelText = modelUserText(entry);
      // The intent layer reads a message without parts as typed: an address in pasted text must not get
      // "You typed it". The parts come from the saved pasted ranges, as a reopened chat's are.
      const parts = saved.parts;
      // The questions the turn's tool results ask, for one answer card; a document's payment buttons stand alone.
      const turnRows: QuestionRow[] = [];
      const turnCalls: ProposalCall[] = [];
      const documentChoice: { row?: QuestionRow } = {};
      let documentExpired = false;
      // The intent layer's latest reason for asking or not proposing, for the user: shown by the page, not the model.
      let turnWhy = null as string | null;
      // The access layer's warnings are shown from each tool result, whatever the model says.
      const dispatch = registry
        ? async (name: string, args: string) => {
            const result = await registry.dispatch(name, args);
            if (hasUntrustedText(result)) s.automation?.guard.taint("text from an unlisted token");
            this.showToolWarnings(name, result);
            const why = reasonWhyFrom(name, result);
            if (why) turnWhy = why;
            const call = isReproposedTool(name) ? turnCalls.push({ name, args: argsOf(args) }) - 1 : undefined;
            // A swap asks exactly as a transfer does; only its rows' words differ.
            const swap = isSwapTool(name);
            const add = (kind: ChoiceKind, choices: readonly ReplyChoice[], extra: Partial<QuestionRow> = {}): QuestionRow => {
              const row: QuestionRow = { key: `${kind}-${turnRows.length}`, kind, choices, ...(call !== undefined ? { call } : {}), ...(swap ? { swap: true as const } : {}), ...extra };
              turnRows.push(row);
              return row;
            };
            const amounts = choicesFrom(name, result);
            if (amounts.length) add("amount", amounts, { input: "amount", ...writtenAmount(amounts[0]!.reply) });
            const send = sendChoicesFrom(name, result);
            if (send.length) add("send", send, why ? { why } : {});
            const contacts = contactChoicesFrom(name, result);
            if (contacts.length) add("contact", contacts, { input: "text" });
            // An amount in another currency is answered as text: a dollar amount, or a rate such as "1 USD = 95 INR".
            for (const field of typedFieldsFrom(name, result)) add("missing", [], { subject: field, input: field === "amount" ? "amount" : "text" });
            const payPicks = payChoicesFrom(name, result);
            if (payPicks.length) add("pay", payPicks, { input: "text" });
            const tokenPicks = tokenChoicesFrom(name, args, result, s.core.tokens, NETWORK.currencySymbol);
            if (tokenPicks.length) add("token", tokenPicks, { input: "text" });
            for (const row of askRowsFrom(name, result)) add("ask", row.choices, { question: row.question!, input: "text" });
            return result;
          }
        : null;
      // The buttons use reader facts. The intent layer receives the recent visible text separately.
      if (registry) {
        const ids = recentDocumentIds(this.#entries, userId);
        registry.setDocumentScope(ids);
        s.intentLayer.setDocuments?.([]);
        if (s.intentLayer.setDocuments && ids.length) {
          const documents = await s.documents.intentDocuments(this.session.id, ids, stop.signal);
          if (stop.signal.aborted) throw new TurnStoppedError();
          s.intentLayer.setDocuments(documents);
        }
      }
      if (dispatch) {
        for (const documentId of readableAttachmentIds(attached)) {
          const call = { type: "tool_call" as const, id: `page-${newId()}`, name: "read_document", arguments: JSON.stringify({ documentId }) };
          const result = await dispatch(call.name, call.arguments);
          // Shown once, when the document comes with its message; the model reading it again later shows nothing.
          const readerFound = readerFoundFrom(call.name, result);
          if (readerFound) this.#push({ kind: "reader-found", ...readerFound }); // shown, not saved: document values
          if (documentExpiredIn(call.name, result)) documentExpired = true;
          const fromDocument = documentChoicesFrom(call.name, result);
          if (fromDocument.length) documentChoice.row = { key: "document", kind: "document", choices: fromDocument };
          const single = singleDocumentPaymentFrom(call.name, result);
          if (single.length) documentChoice.row = { key: "document", kind: "document-single", choices: single };
          const byContact = contactDocumentPaymentFrom(call.name, result, s.addressBook.entries());
          if (byContact.length) documentChoice.row = { key: "document", kind: "document-contact", choices: byContact };
          this.#record({ kind: "calls", calls: [call], by: "page", step: null });
          this.#record({ kind: "result", callId: call.id, ok: result.ok, result: JSON.parse(JSON.stringify(result, bigintAsText)), forModel: undefined });
        }
      }
      // Approve stays disabled until the turn ends: a later step may still be blocked.
      this.turnInProgress = true;
      this.changes.notify();
      if (stop.signal.aborted) throw new TurnStoppedError();
      // A clicked document payment, a typed exact payment, or a proposal with the card's answers put in, is
      // proposed by the page itself.
      // Text pasted into the box never counts as typed, so a message with any is left to the model and the checks.
      const shortcut = origin === "pasted" ? documentReplyTransfer(text) : parts?.some((p) => p.origin !== "typed") ? null : typedPaymentTransfer(text);
      const chosen: ProposalCall | null = again ?? (shortcut ? { name: "propose_transfer", args: shortcut } : null);
      const step = chosen ? withFirstToolCall(s.requestStep, chosen.name, chosen.args) : s.requestStep;
      // An amount the user's request writes in a form with more than one reading is asked about before any model
      // runs, on one card with the saved names the chat server asks about (it then runs no model either).
      const typedText = parts ? parts.filter((p) => p.origin === "typed").map((p) => p.text).join(" ") : saved.typed;
      const amountRows: QuestionRow[] =
        choice || chosen || origin === "pasted"
          ? []
          : unclearAmountQuestions(typedText, this.#readingContext())
              .filter((q) => /^\d[\d.,]{0,30}$/.test(q.raw)) // the chat server keeps "By 0,5 I meant …" for the model
              .map((q, i) => ({ key: `amount-${i}`, kind: "amount", subject: q.raw, choices: q.choices, input: "amount" }));
      // The model gets the chat's finished turns; this turn's user entry is still running, so it is not among them.
      const history = buildModelContext(this.#entries, (card) => cardRecord(card, cardStatus(card, s.core), card.card === "transfer" ? this.#review(card.ref) : null));
      const turn = await runChatTurn(history, modelText, step, dispatch, {
        ...TOOL_LIMITS,
        ...(direct ? { allowDirect: true } : {}),
        intent: s.intentLayer,
        turnId,
        intentText: saved.text,
        ...(parts ? { parts } : {}),
        ...(amountRows.length ? { checkOnly: true } : {}),
        // Several payments (or several swaps) in one step: the judge is asked about them in one call, not one each.
        beforeCalls: async (calls) => {
          const controller = s.core.controller;
          if (!controller) return () => {};
          const of = (name: string) => calls.filter((c) => c.name === name).map((c) => argsOf(c.arguments));
          const [transfers, swaps] = [of("propose_transfer"), of("propose_swap")];
          const drops = [
            ...(transfers.length > 1 ? [await controller.primeTransferJudges(transfers)] : []),
            ...(swaps.length > 1 ? [await controller.primeSwapJudges(swaps)] : []),
          ];
          return () => drops.forEach((drop) => drop());
        },
        withdrawProposal: (id, why) => {
          // A limit-order card is dismissed the same way whether the turn was blocked or stopped.
          if (s.core.limits?.list().some((r) => r.id === id)) return this.#withdrawLimit(id);
          const controller = s.core.controller;
          if (!controller) return false;
          const before = controller.getReview(id).state;
          const withdraw = why === "stopped" ? controller.withdrawFromStoppedTurn(id) : why === "failed" ? controller.withdrawFromFailedTurn(id) : controller.withdrawFromBlockedTurn(id);
          return withdraw.state !== before;
        },
        withdrawWalletRequest: (id) => {
          try {
            return s.core.automations?.dismiss(id).state === "dismissed";
          } catch {
            return false;
          }
        },
        record: (event) => this.#record(event),
        trace: (e) => this.#debug(e),
        stop: stop.signal,
      });
      this.#stop = null; // the payments below run once the turn has ended unstopped
      if (turn.stopped) {
        [status, reason] = ["stopped", TURN_STOPPED];
        if (turn.withdrawnProposalIds.length) this.#notice("info", `Withdrew ${turn.withdrawnProposalIds.length} proposal(s) from the stopped reply. Nothing was sent.`);
        if (turn.withdrawnWalletRequestIds.length) this.#notice("info", `Withdrew ${turn.withdrawnWalletRequestIds.length} wallet request(s) from the stopped reply. Nothing was sent.`);
        return;
      }
      // Saved contacts' names may mean something else here, or an amount can be read two ways: the user answers on
      // one card before any model reads the message. The turn counts as finished, so the message goes with the answers.
      if (turn.collision !== undefined) {
        const names = collisionRowsFrom(turn.collision);
        // An amount inside a saved name is asked about only once the name turns out not to be the contact.
        const asked = names ? [...names, ...amountRows.filter((a) => !names.some((n) => n.subject!.includes(a.subject!)))] : [];
        // Nothing readable to ask (a malformed or empty question list): an empty card would lock the chat box.
        if (!asked.length) {
          [status, reason] = ["failed", "The chat server sent a question this page could not read. Send your message again."];
          return;
        }
        status = "ok";
        this.#noteQuestion(turnId, asked);
        return this.#showChoices(asked);
      }
      const final = turnState.final;
      if (turn.offTopic) {
        // The topic check refused the message: its refusal is the reply, worded as one, not a safety block.
        // Like any block, the turn stays out of the model's history (its status is not ok).
        status = "off_topic";
        this.#put({ id: newId(), turnId, at: Date.now(), kind: "assistant", action: "final", by: "page", text: turn.answer });
      } else if (turn.blocked) {
        [status, reason] = ["blocked", turn.answer];
      } else if (final) {
        status = final.by === "page" ? "local" : "ok";
      } else {
        status = "ok";
        this.#notice("error", turn.answer); // the model still asked for tools when it had to answer
      }
      if (turn.usedLocalModel) this.#notice("info", LOCAL_FALLBACK_NOTE);
      if (turn.sentDirectly) this.#notice("warning", SENT_DIRECTLY_NOTE);
      // An off-topic message is not a refusal of anything the automation set up.
      if (turn.blocked && !turn.offTopic) s.automation?.guard.recordRefusal();
      const keptAll = turn.proposalIds.filter((id) => !turn.withdrawnProposalIds.includes(id));
      // Limit-order cards have their own card: never paid automatically or grouped with transfers.
      const keptLimits = keptAll.filter((id) => s.core.limits?.list().some((r) => r.id === id));
      const kept = keptAll.filter((id) => !keptLimits.includes(id));
      const keptRequests = turn.walletRequestIds.filter((id) => !turn.withdrawnWalletRequestIds.includes(id));
      if (documentExpired && !turn.blocked) this.#notice("warning", DOCUMENT_EXPIRED);
      const documentRow = documentChoice.row;
      const showDocumentButtons = documentRow !== undefined && !turn.blocked && !(isSinglePayKind(documentRow.kind) && kept.length > 0);
      // A blocked turn's proposals are withdrawn: its questions are not asked either.
      const rows = turn.blocked ? [] : documentRow ? (showDocumentButtons ? [documentRow] : []) : orderedRows(turnRows);
      // Why ETHPS asked or did not propose: on the card, or its own line when the turn proposed nothing.
      const why = turnWhy ?? undefined;
      if (why && !rows.length && !turn.blocked && keptAll.length === 0 && keptRequests.length === 0) this.#notice("info", why);
      if (rows.length) {
        this.#showChoices(rows, turnCalls);
        this.#noteQuestion(turnId, rows);
      }
      if (turn.withdrawnProposalIds.length) this.#notice("blocked", `Withdrew ${turn.withdrawnProposalIds.length} proposal(s) from this blocked turn. Nothing was sent.`);
      if (turn.withdrawnWalletRequestIds.length) this.#notice("blocked", `Withdrew ${turn.withdrawnWalletRequestIds.length} wallet request(s) from this blocked turn. Nothing was sent.`);
      for (const id of keptRequests) this.#walletCard(id);
      for (const id of keptLimits) this.#limitCard(id);
      for (const id of kept) this.#transferCard(id);
      // The turn ended unblocked: what it set up for automatic payment is paid now, then the rest is grouped.
      this.turnInProgress = false;
      await this.#payAutomatically(kept);
      await this.#groupTurn(kept);
    } catch (error) {
      if (error instanceof TurnStoppedError) [status, reason] = ["stopped", TURN_STOPPED];
      else {
        reason = error instanceof Error && error.message ? error.message : "The chat request failed. Send your message again.";
        this.#debug({ kind: "error", message: reason });
        const withdrawn = (error as { withdrawn?: unknown }).withdrawn;
        if (typeof withdrawn === "number" && withdrawn > 0) this.#notice("info", `Withdrew ${withdrawn} proposal(s) from the failed reply. Nothing was sent.`);
        if (error instanceof ModelUnavailableError) this.#notice("info", MODEL_UNAVAILABLE_NOTE);
        if (error instanceof PrivateConnectionError) {
          this.#privateFailed.add(userId);
          directRelay.onDown.forEach((tell) => tell()); // the note under the chat box shows at once
        }
      }
    } finally {
      this.#setUser(userId, { status, ...(reason ? { reason } : {}) });
      if (status === "blocked" && this.ended) this.#notice("blocked", CHAT_ENDED);
      this.#turn = null;
      this.#recordTurn(turnAt);
      this.#stop = null;
      this.turnInProgress = false;
      this.busy = false;
      this.status = "";
      this.#refresh();
    }
  }

  /** Pays a finished turn's automatic proposals in one session-key transaction; the rest become normal cards. */
  async #payAutomatically(ids: readonly string[]): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller) return;
    const due = ids.filter((id) => {
      try {
        return controller.getReview(id).state === "auto_authorised";
      } catch {
        return false;
      }
    });
    if (!due.length) return;
    let results: TransferReview[];
    try {
      results = await controller.executeAutomaticGroup(due);
    } catch (error) {
      return this.#notice("error", toErrorInfo(error).message);
    }
    const held = results.filter((r) => r.state === "auto_authorised" && r.execution?.heldForUser);
    if (held.length) {
      this.#notice("info", `${held.length} automatic payments could not be paid together, so nothing was paid. The approval window asks whether to pay them one at a time or let you approve each yourself; Review in the chat opens it.`);
    }
    const paid = results.filter((r) => r.state === "confirmed");
    const oneTx = paid.length > 1 && new Set(paid.map((r) => r.txHash)).size === 1;
    if (oneTx) this.#notice("info", `Paid ${paid.length} payments automatically under your MetaMask permission, in one transaction: ${paid.map(reviewSummary).join("; ")}.`);
    for (const after of results.filter((r) => !held.includes(r))) {
      const what = reviewSummary(after);
      if (after.state === "confirmed") {
        if (!oneTx) this.#notice("info", `Paid automatically under your MetaMask permission: ${what}.`);
      } else if (after.state === "awaiting_user_approval") this.#notice("info", `Not paid automatically: ${after.execution?.reasons[0] ?? "a check did not pass"}. ${what} is waiting for your approval.`);
      else this.#notice("info", `The automatic payment ended as "${after.state}". Activity shows why.`);
    }
    this.#s.wallet.changes.notify();
  }

  /** What one message left waiting goes on one group card, so it needs one MetaMask confirmation. */
  async #groupTurn(ids: readonly string[]): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller || (await this.#s.batchSupport()) === "none") return;
    const open = new Set(controller.listBatches().filter((b) => ["awaiting_user_approval", "approved", "wallet_requested"].includes(b.state)).flatMap((b) => b.memberIds));
    const pick = turnGroup(controller.listReviews(), ids).filter((id) => !open.has(id));
    if (pick.length < 2) return;
    try {
      await controller.createBatch(pick, { by: "turn" });
    } catch {
      // Not groupable after all: the cards stay.
    }
  }
}

/** A tool call's arguments as an object ({} when they are not one). */
const FINDING_ORDER: readonly AddressFinding["code"][] = ["lookalike", "contract", "delegated"];

const findingWords = (f: AddressFinding): string =>
  f.code === "lookalike" ? `looks like your contact ${f.contacts.join(", ")} (different address)` : f.code === "contract" ? "a contract, not a personal account" : "a smart account (EIP-7702) with code ETHPS does not know";

/** check_address's one chat line, most serious finding first: "Address check · 0x4B20…02db: …"; null when it found nothing. */
function addressCheckLine(r: { address?: unknown; findings?: unknown }): string | null {
  if (typeof r.address !== "string" || !Array.isArray(r.findings)) return null;
  const findings = r.findings as AddressFinding[];
  const words = FINDING_ORDER.flatMap((code) => findings.filter((f) => f.code === code).map(findingWords));
  return words.length ? `Address check · ${shortAddress(r.address)}: ${words.join("; ")}` : null;
}

/** get_wallet_info's warnings about the user's own account, as one chat line; null when there are none. */
function walletWarningLine(r: { warnings?: unknown }): string | null {
  const warnings = Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === "string" && w.length > 0) : [];
  return warnings.length ? `Wallet warning: ${warnings.join(" ")}` : null;
}

function argsOf(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The amount as the user wrote it, from an amount button's message ("By 0,5 I meant 0.5 ETH"). */
function writtenAmount(reply: string): { subject?: string } {
  const raw = /^By (\d[\d.,]{0,30}) I meant /.exec(reply)?.[1];
  return raw ? { subject: raw } : {};
}

/** The longest answer typed to the assistant's own question (the card's field allows as much). */
export const ASK_ANSWER_MAX = 200;

/**
 * The card's rows, each question once (two calls can ask the same). A question two calls asked names no call, so the
 * page proposes neither itself: the answer goes to the model, which has both calls' results and makes both again.
 */
function orderedRows(rows: readonly QuestionRow[]): QuestionRow[] {
  const kept = new Map<string, QuestionRow>();
  for (const r of rows) {
    const id = JSON.stringify([r.kind, r.subject, r.question, r.choices]);
    const first = kept.get(id);
    if (!first) kept.set(id, r);
    else if (first.call !== r.call) {
      const { call, ...shared } = first;
      void call; // asked by more than one call: it belongs to none of them
      kept.set(id, shared);
    }
  }
  return [...kept.values()];
}
