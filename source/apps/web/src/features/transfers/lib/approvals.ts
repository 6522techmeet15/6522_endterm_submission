import type { WalletAutomations, WalletRequestView } from "#packages/core/automations/index.js";
import type { BatchReview, PendingDiagnosis, TransferReview } from "#packages/core/controller/index.js";
import { cardAdvice, type FeeAdvice } from "#packages/core/fees/index.js";
import type { IntentField } from "#packages/core/intent/index.js";
import type { LimitOrderController, LimitRecord } from "#packages/core/limit/index.js";
import type { AtomicBatchSupport } from "#packages/core/wallet/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import type { ChatModel } from "@/features/chat/lib/chat-model";
import { NETWORK, PAGE } from "@/lib/config";
import { createChanges } from "@/lib/utils";
import type { Services } from "@/providers/services";
import { groupable, groupReady, membersAsking, heldForUser, queuedIds } from "./batch";
import { allConfirmed, amountPhrase, isWaiting, reviewSummary, reviewTitle } from "./transfer-review";
import { shortAddress } from "@/lib/format";

/** What the approval deck can show, one card in front at a time. */
export type OverlayItem =
  | { readonly kind: "held"; readonly key: string; readonly reviews: TransferReview[] }
  | { readonly kind: "group"; readonly key: string; readonly group: BatchReview }
  | { readonly kind: "single"; readonly key: string; readonly review: TransferReview }
  /** A CoW limit order, its cancellation, or an undo step: its own card, approved there. */
  | { readonly kind: "limit"; readonly key: string; readonly record: LimitRecord }
  /** A MetaMask request (a scheduled or recurring payment, a permission, a batch): its own card, opened there. */
  | { readonly kind: "wallet"; readonly key: string; readonly view: WalletRequestView };

export interface CardContext {
  /** Fields the user ticked ("this value came from a document; I checked it"). */
  readonly confirmed: ReadonlySet<IntentField>;
  /** This proposal is being executed right now. */
  readonly busy: boolean;
  /** Another one is being executed: nothing else can be approved meanwhile. */
  readonly locked: boolean;
  /** A chat turn is running; what it set up cannot be approved until it ends unblocked. */
  readonly turnInProgress: boolean;
  readonly pending?: PendingDiagnosis;
  readonly explorerUrl?: string;
  readonly localChain: boolean;
  readonly now: number;
  /** Shown inside a group: the group card has the only Send button. */
  readonly inGroup?: boolean;
  /** One sentence of network fee advice when fees are high (packages/core/fees cardAdvice). */
  readonly feeAdvice?: string;
}

const APP = "Access layer";

/** A waiting item in a few words, for the line on Home ("0.01 ETH to Rahul"). */
export function itemTitle(i: OverlayItem, nameOf: (address: string) => string | null = () => null): string {
  if (i.kind === "held") return `${i.reviews.length} automatic payments`;
  if (i.kind === "group") return i.group.request ? `${i.group.members.length} payments, part ${i.group.request.page} of ${i.group.request.pages}` : `${i.group.members.length} payments together`;
  if (i.kind === "limit") return i.record.kind === "limit_order" ? "A limit order" : "A limit-order step";
  if (i.kind === "wallet") return i.view.title;
  const r = i.review;
  if (r.swap || r.approval || r.revoke) return reviewSummary(r).replace(/^./, (c) => c.toUpperCase());
  return `${amountPhrase(r)} to ${r.recipientName ?? nameOf(r.recipient) ?? shortAddress(r.recipient)}`;
}

/** The proposal or request ids an item is about (the ids chat cards and Review buttons carry). */
/** When an item was made (a group or held set: its oldest payment), for the deck's left-to-right order. */
function madeAt(i: OverlayItem): number {
  const at = (r: TransferReview) => Date.parse(r.createdAt) || 0;
  if (i.kind === "held") return Math.min(...i.reviews.map(at));
  if (i.kind === "group") return Math.min(...i.group.members.map(at));
  if (i.kind === "single") return at(i.review);
  return i.kind === "limit" ? i.record.createdAt : i.view.createdAt;
}
const byAge = (items: readonly OverlayItem[]) => [...items].sort((a, b) => madeAt(a) - madeAt(b));

function refsOf(i: OverlayItem): string[] {
  if (i.kind === "group") return [...i.group.memberIds, ...(i.group.request?.queuedIds ?? [])];
  if (i.kind === "held") return i.reviews.map((r) => r.proposalId);
  return [i.key];
}

/** The approval window's state and actions (chat.ts's renderReviews, proceed, sendGroup and friends). */
export class Approvals {
  readonly changes = createChanges();
  /** The proposal or group being executed; while set, nothing else can be approved. */
  busy: string | null = null;
  batchSupport: AtomicBatchSupport = "none";
  #s: Services;
  #chat: ChatModel;
  #ticks = new Map<string, Set<IntentField>>();
  /** Per group, the payments the user unticked on its card (#410); they are left out when it is sent. */
  #leftOut = new Map<string, Set<string>>();
  /** Items the user put off with "Later" (or Esc); Review in the chat brings one back. */
  #deferred = new Set<string>();
  #shown: string | null = null;
  /** Items the deck has already shown; one that arrives later comes to the front by itself. */
  #seen = new Set<string>();
  /** Why each sent transfer has no receipt yet, once the page has looked. */
  #pending = new Map<string, PendingDiagnosis>();
  #polling = false;
  /** The network's recent fees, read at most once a minute while a card waits; never from a model or a document. */
  #fees: FeeAdvice | null = null;
  #feesAt = 0;
  #limits: LimitOrderController | null = null;
  #automations: WalletAutomations | null = null;

  constructor(services: Services, chat: ChatModel) {
    this.#s = services;
    this.#chat = chat;
    const notify = () => this.changes.notify();
    services.core.changes.subscribe(notify);
    services.core.changes.subscribe(() => {
      const limits = services.core.limits;
      if (!limits || limits === this.#limits) return;
      this.#limits = limits;
      limits.subscribe(notify);
    });
    services.core.changes.subscribe(() => {
      const automations = services.core.automations;
      if (!automations || automations === this.#automations) return;
      this.#automations = automations;
      automations.subscribe(notify);
    });
    chat.changes.subscribe(notify);
    services.wallet.changes.subscribe(() => void this.#refreshBatchSupport());
    services.core.changes.subscribe(() => void this.#refreshBatchSupport());
    setInterval(() => void this.#pollSent(), PAGE["web.sent_transfer_poll_s"] * 1000);
  }

  async #refreshBatchSupport(): Promise<void> {
    const support = await this.#s.batchSupport();
    if (support === this.batchSupport) return;
    this.batchSupport = support;
    this.changes.notify();
  }

  /** A chat reply is running: nothing in the window can be approved until it ends. */
  get replying(): boolean {
    return this.#chat.turnInProgress;
  }

  ticks(id: string): ReadonlySet<IntentField> {
    return this.#ticks.get(id) ?? new Set();
  }

  #refreshFees(): void {
    const controller = this.#s.core.controller;
    if (!controller || Date.now() - this.#feesAt < 60_000) return;
    this.#feesAt = Date.now();
    void controller
      .getNetworkFees()
      .then((fees) => {
        const next = fees.advice ?? null;
        const changed = next?.level !== this.#fees?.level || next?.baseFeeWei !== this.#fees?.baseFeeWei;
        this.#fees = next;
        if (changed) this.changes.notify();
      })
      .catch(() => undefined); // no advice is fine: the card still shows the wallet's fee estimate
  }

  cardContext(review: TransferReview, inGroup = false): CardContext {
    if (review.state === "awaiting_user_approval") this.#refreshFees();
    // Priced with this card's own gas estimate, so a token payment is not understated.
    const feeAdvice = this.#fees ? cardAdvice(this.#fees, review.gasLimit ? { gasUnits: BigInt(review.gasLimit) } : {}) : null;
    const pending = this.#pending.get(review.proposalId);
    return {
      confirmed: this.ticks(review.proposalId),
      busy: this.busy === review.proposalId,
      locked: this.busy !== null,
      turnInProgress: this.#chat.turnInProgress,
      ...(pending ? { pending } : {}),
      ...(NETWORK.blockExplorerUrl ? { explorerUrl: NETWORK.blockExplorerUrl } : {}),
      localChain: NETWORK.isLocal,
      now: Date.now(),
      ...(inGroup ? { inGroup } : {}),
      ...(feeAdvice ? { feeAdvice } : {}),
    };
  }

  /** Held automatic payments (a question) first, then open groups, then single transfers, then limit-order cards, then MetaMask requests. */
  items(): OverlayItem[] {
    const controller = this.#s.core.controller;
    if (!controller) return [];
    const all = [...controller.listReviews()].reverse();
    const items: OverlayItem[] = [];
    const held = heldForUser(all);
    if (held.length) items.push({ kind: "held", key: "held", reviews: held });
    // A group waits for the user while open, or when MetaMask has not said whether it went through.
    const batches = controller.listBatches();
    const groups = batches.filter((b) => b.state === "awaiting_user_approval" || (b.state === "wallet_requested" && b.error !== undefined));
    // A request's later payments wait for their page; they are not single cards meanwhile.
    const grouped = new Set([...groups.flatMap((g) => g.memberIds), ...queuedIds(batches)]);
    for (const g of groups) items.push({ kind: "group", key: g.batchId, group: g });
    for (const r of all.filter(isWaiting)) if (!grouped.has(r.proposalId)) items.push({ kind: "single", key: r.proposalId, review: r });
    for (const r of this.#s.core.limits?.waiting() ?? []) items.push({ kind: "limit", key: r.id, record: r });
    for (const v of this.#s.core.automations?.requests() ?? []) if (v.state === "waiting_for_user") items.push({ kind: "wallet", key: v.requestId, view: v });
    return items;
  }

  /**
   * The item the deck shows in front: never the one being sent, and none while a limit order runs. A card that arrives after a
   * reply comes to the front (the newest one); otherwise the one the user picked stays. While a reply runs only
   * the item opened with Review shows (its Approve waits for the reply); the reply's own cards come when it ends.
   * Cards of another chat are not offered here: their Review is in that chat.
   */
  current(): { item: OverlayItem; position: number; total: number } | null {
    const items = this.items();
    for (const key of [...this.#deferred]) if (!items.some((i) => i.key === key)) this.#deferred.delete(key);
    // The card being sent leaves while MetaMask has it; the others stay, their buttons off until it ends (locked).
    const offered = items.filter((i) => !this.#deferred.has(i.key) && i.key !== this.busy);
    // A limit order's steps running means MetaMask has taken over, as for a transfer being sent.
    const limitRunning = this.#s.core.limits?.list().some((r) => r.state === "running") ?? false;
    for (const key of [...this.#seen]) if (!items.some((i) => i.key === key)) this.#seen.delete(key);
    const shown = offered.find((i) => i.key === this.#shown);
    const here = this.#chat.turnInProgress ? [] : offered.filter((i) => !this.#chat.inOtherChat(refsOf(i)));
    const fresh = byAge(here.filter((i) => !this.#seen.has(i.key))).at(-1);
    const item = limitRunning ? undefined : (fresh ?? shown ?? here[0]);
    if (item) for (const i of here) this.#seen.add(i.key);
    this.#shown = item?.key ?? null;
    return item ? { item, position: items.indexOf(item) + 1, total: items.length } : null;
  }

  /**
   * The cards beside the one shown, oldest on the left; cards the user closed are left out. Another chat's
   * cards never open the deck by themselves (current()), but once it is open they stand in it too.
   */
  deck(): OverlayItem[] {
    // While a reply runs, a card it is still making waits out of the deck (and out of Combine) until the reply ends.
    const ready = (key: string) => !this.#chat.turnInProgress || this.#seen.has(key);
    return byAge(this.items().filter((i) => i.key !== this.busy && (i.key === this.#shown || (!this.#deferred.has(i.key) && ready(i.key)))));
  }

  /**
   * "Later": it stays waiting (transfers expire on their own) and Review in the chat brings it back. With a
   * key only that card closes and its neighbour comes to the front; without one, every card closes.
   */
  later(key?: string): void {
    if (key) {
      const deck = this.deck();
      const at = deck.findIndex((i) => i.key === key);
      this.#shown = (deck[at + 1] ?? deck[at - 1])?.key ?? null;
      this.#deferred.add(key);
    } else for (const i of this.items()) this.#deferred.add(i.key);
    this.changes.notify();
  }

  /** Where a proposal's card stands, for its button in the chat: in front, behind it in the deck, closed by the user, or none of these. */
  placeOf(proposalId: string): "front" | "deck" | "closed" | null {
    const item = this.items().find((i) => refsOf(i).includes(proposalId));
    if (!item) return null;
    const front = this.current()?.item.key;
    if (item.key === front) return "front";
    if (this.#deferred.has(item.key)) return "closed";
    return front && this.deck().some((i) => i.key === item.key) ? "deck" : null;
  }

  /** Review on the "waiting for you" line: every waiting card back in the deck, this one in front. */
  openAll(key: string): void {
    this.#deferred.clear();
    this.open(key);
  }

  /** Opens one waiting item by its key (Review on Home and in Activity). */
  open(key: string): void {
    this.#deferred.delete(key);
    this.#shown = key;
    this.changes.notify();
  }

  /** Review in the chat: true when the proposal (or its group) is waiting and now shown. */
  review(proposalId: string): boolean {
    const item = this.items().find((i) => refsOf(i).includes(proposalId));
    if (!item) return false;
    this.#deferred.delete(item.key);
    this.#shown = item.key;
    this.changes.notify();
    return true;
  }

  /** A tick box: one can confirm several values ("recipient,amount"). */
  tick(id: string, fields: readonly IntentField[], checked: boolean): void {
    const ticks = new Set(this.ticks(id));
    for (const f of fields) {
      if (checked) ticks.add(f);
      else ticks.delete(f);
    }
    this.#ticks.set(id, ticks);
    this.changes.notify();
  }

  #fail(error: unknown): void {
    this.#chat.append(APP, toErrorInfo(error).message);
  }

  /** Approve and open MetaMask, for exactly the digest the card was drawn with. */
  async proceed(id: string, digest: string): Promise<void> {
    const controller = this.#s.core.controller;
    const review = controller?.getReview(id);
    const ticks = this.ticks(id);
    if (!controller || !review?.canProceed || !allConfirmed(review, ticks) || this.busy || this.#chat.turnInProgress) return;
    this.busy = id;
    this.changes.notify(); // its card leaves the deck: MetaMask shows the transaction from here
    try {
      await controller.approve(id, digest, [...ticks]);
      const result = await controller.execute(id);
      if (result.state === "submitted") await controller.trackReceipt(id);
      this.#s.wallet.changes.notify();
    } catch (error) {
      this.#fail(error);
    } finally {
      this.busy = null;
      this.changes.notify();
    }
  }

  cancel(id: string): void {
    try {
      this.#s.core.controller?.cancel(id);
    } catch (error) {
      this.#fail(error);
    }
  }

  /** "I checked the contract, use this token": same rule as Approve. */
  acknowledge(id: string, digest: string): void {
    if (this.busy || this.#chat.turnInProgress) return;
    try {
      this.#s.core.controller?.acknowledgeUntrustedToken(id, digest);
    } catch (error) {
      this.#fail(error);
    }
  }

  /** The user's own grouping of the waiting transfers (nothing is approved by it). */
  async createGroup(): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller || this.busy || this.#chat.turnInProgress) return;
    try {
      this.#shown = (await controller.createBatch(groupable(controller.listReviews()).map((r) => r.proposalId))).batchId;
    } catch (error) {
      this.#fail(error);
    }
    this.changes.notify();
  }

  /** The payments unticked on a group's card. */
  leftOut(batchId: string): ReadonlySet<string> {
    return this.#leftOut.get(batchId) ?? new Set();
  }

  /** A row's tick box on a group card: unticked payments are left out (and recorded as rejected) when the group is sent. */
  toggleRow(batchId: string, proposalId: string, included: boolean): void {
    if (this.busy) return;
    const out = new Set(this.leftOut(batchId));
    if (included) out.delete(proposalId);
    else out.add(proposalId);
    this.#leftOut.set(batchId, out);
    this.changes.notify();
  }

  /** "Approve all": every row ticked again. */
  tickAllRows(batchId: string): void {
    this.#leftOut.delete(batchId);
    this.changes.notify();
  }

  /** A group card's tick for one value (every recipient, or every amount): that tick on each payment that asks for it. */
  tickGroupField(batchId: string, field: IntentField, checked: boolean): void {
    const group = this.#s.core.controller?.getBatch(batchId);
    if (!group || this.busy || group.state !== "awaiting_user_approval") return;
    for (const id of membersAsking(group, field)) {
      const ticks = new Set(this.ticks(id));
      if (checked) ticks.add(field);
      else ticks.delete(field);
      this.#ticks.set(id, ticks);
    }
    this.changes.notify();
  }

  /** Send together: one MetaMask confirmation, for exactly the digest the group card was drawn with. */
  async sendGroup(batchId: string, digest: string): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller || this.busy || this.#chat.turnInProgress) return;
    let batch = controller.getBatch(batchId);
    const leftOut = this.leftOut(batchId);
    if (!groupReady(batch, (id) => this.ticks(id), leftOut)) return;
    const picked = batch.members.filter((m) => !leftOut.has(m.proposalId));
    this.busy = batchId;
    this.changes.notify();
    try {
      await controller.approveBatch(
        batchId,
        digest,
        Object.fromEntries(picked.map((m) => [m.proposalId, [...this.ticks(m.proposalId)]])),
        leftOut.size > 0 ? picked.map((m) => m.proposalId) : undefined,
      );
      this.#leftOut.delete(batchId);
      this.changes.notify();
      batch = await controller.executeBatch(batchId);
      const part = batch.request && batch.request.pages > 1 ? ` (part ${batch.request.page} of ${batch.request.pages})` : "";
      const skipped = leftOut.size > 0 ? ` You left out ${leftOut.size}; ${leftOut.size === 1 ? "it was" : "they were"} not sent.` : "";
      if (batch.state === "confirmed" && !batch.error) {
        const next = batch.request?.state === "open" ? " The next part is waiting for you." : "";
        this.#chat.append(APP, `Sent ${batch.members.length} payments in one transaction${part}, and each one is confirmed.${skipped}${next}`);
      } else if (batch.error) this.#chat.append(APP, batch.error.message);
      if (batch.request?.state === "stopped" && batch.state !== "confirmed") this.#chat.append(APP, "The rest of this request was not sent: a part of it failed or was rejected, so the parts after it were cancelled.");
      this.#s.wallet.changes.notify();
    } catch (error) {
      this.#fail(error);
    } finally {
      this.busy = null;
      this.changes.notify();
    }
  }

  cancelGroup(batchId: string): void {
    this.#leftOut.delete(batchId);
    try {
      this.#s.core.controller?.cancelBatch(batchId);
    } catch (error) {
      this.#fail(error);
    }
    this.changes.notify();
  }

  /** "Check again": ask MetaMask whether a group went through. */
  async refreshGroup(batchId: string): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller || this.busy) return;
    this.busy = batchId;
    this.changes.notify();
    await controller.refreshBatch(batchId).catch((error: unknown) => this.#fail(error));
    this.busy = null;
    this.changes.notify();
  }

  /** Held automatic payments are paid one at a time ONLY on this explicit yes. */
  async payOneByOne(ids: readonly string[]): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller || this.busy || this.#chat.turnInProgress) return;
    this.busy = "held";
    this.changes.notify();
    try {
      for (const r of await controller.payAutomaticOneByOne(ids)) {
        if (r.state === "confirmed") this.#chat.append(APP, `Paid automatically, on its own, as you allowed: ${reviewSummary(r)}.`);
        else if (r.state === "awaiting_user_approval") this.#chat.append(APP, `Not paid automatically: ${r.execution?.reasons[0] ?? "a check did not pass"}. ${reviewSummary(r)} is waiting for your approval.`);
      }
      this.#s.wallet.changes.notify();
    } catch (error) {
      this.#fail(error);
    } finally {
      this.busy = null;
      this.changes.notify();
    }
  }

  declineOneByOne(ids: readonly string[]): void {
    if (this.busy || this.#chat.turnInProgress) return;
    this.#s.core.controller?.declineAutomaticOneByOne(ids);
    this.changes.notify();
  }

  /** Sent transfers: refresh each one's status, and after 20 s ask why it has no receipt. */
  async #pollSent(): Promise<void> {
    const controller = this.#s.core.controller;
    if (!controller || this.#polling) return;
    this.#polling = true;
    try {
      // A request's page sent but not confirmed yet: once it is, its next page is made (#410).
      for (const b of controller.listBatches()) {
        if (b.state === "submitted" && b.request?.state === "open" && this.busy !== b.batchId) await controller.refreshBatch(b.batchId).catch(() => undefined);
      }
      for (const review of controller.listReviews()) {
        const id = review.proposalId;
        if (review.state !== "submitted" || this.busy === id) continue;
        const now = await controller.refreshStatus(id).catch(() => review);
        const before = JSON.stringify(this.#pending.get(id) ?? null);
        let note: PendingDiagnosis | null = null;
        if (now.state === "submitted") {
          const sent = [...now.history].reverse().find((h) => h.state === "submitted");
          const waited = Date.now() - Date.parse(sent?.at ?? now.createdAt);
          const d = waited >= 20_000 ? await controller.diagnosePending(id).catch(() => null) : null;
          if (d && (d.kind === "nonce_gap" || d.kind === "unknown" || (d.kind === "waiting" && waited >= 60_000))) note = d;
        }
        if (note) this.#pending.set(id, note);
        else this.#pending.delete(id);
        if (note && JSON.stringify(note) !== before) this.#announcePending(now, note);
      }
    } finally {
      this.#polling = false;
    }
  }

  #announcePending(review: TransferReview, note: PendingDiagnosis): void {
    const title = reviewTitle(review);
    if (note.kind === "nonce_gap") {
      this.#chat.append(APP, `${title} is stuck: your wallet sent it as transaction number ${note.txNonce}, but your account is at number ${note.accountNonce} on this network. In your wallet: Settings, Advanced, Clear activity tab data.`);
    } else if (note.kind === "unknown") {
      this.#chat.append(APP, `The network does not know ${title}. It may have been dropped; check your wallet's activity before trying again.`);
    } else if (note.kind === "waiting") {
      this.#chat.append(APP, `${title} is taking longer than usual to confirm. Check your wallet's activity if it stays like this.`);
    }
  }
}
