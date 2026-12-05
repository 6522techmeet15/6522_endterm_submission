import type { LimitOrderController, LimitRecord, LimitStore, LimitTick, UserText } from "#packages/core/limit/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import type { Automations } from "@/features/automations/lib/automations";
import type { ChatModel } from "@/features/chat/lib/chat-model";
import type { KeyValueStorage } from "@/lib/utils";
import type { Approvals } from "@/features/transfers/lib/approvals";
import { isLive, outcomeKey, outcomeLine } from "@/features/limit-orders/lib/limit-text";
import { createChanges } from "@/lib/utils";
import type { Services } from "@/providers/services";

const APP = "Access layer";
/** How often open orders are checked with CoW and the chain while the page is open. */
const REFRESH_MS = 20_000;
const KEPT = 200;

/** Saved cards are public order data (terms, IDs, MetaMask's answers), never a key. Per network. */
export function limitStore(storage: KeyValueStorage | null, networkKey: string): LimitStore {
  const key = `ethps.limit-orders.${networkKey}.v1`;
  return {
    load() {
      try {
        const parsed = JSON.parse(storage?.getItem(key) ?? "[]") as unknown;
        return Array.isArray(parsed) ? parsed.slice(-KEPT) : [];
      } catch {
        return [];
      }
    },
    save(records) {
      try {
        storage?.setItem(key, JSON.stringify(records.slice(-KEPT)));
      } catch {
        // Storage full or blocked: the cards still work until the page is reloaded.
      }
    },
  };
}

/** The user's messages in the open chat: a limit order's amount and price must be among them. */
export class TypedMessages {
  #items: UserText[] = [];
  add(text: string, pasted: boolean): void {
    this.#items = [...this.#items, { text, pasted }].slice(-50);
  }
  reset(): void {
    this.#items = [];
  }
  list(): readonly UserText[] {
    return this.#items;
  }
}

/** The page's side of limit orders: every method here starts from the user's own click. */
export class LimitOrders {
  readonly changes = createChanges();
  /** The card whose steps are running; nothing else can start meanwhile. */
  busy: string | null = null;
  readonly checking = new Set<string>();
  #s: Services;
  #chat: ChatModel;
  #approvals: Approvals;
  #automations: Automations;
  #ticks = new Map<string, Set<LimitTick>>();
  #attached: LimitOrderController | null = null;
  #announced = new Map<string, string>();
  #refreshing = false;

  constructor(services: Services, chat: ChatModel, approvals: Approvals, automations: Automations) {
    this.#s = services;
    this.#chat = chat;
    this.#approvals = approvals;
    this.#automations = automations;
    const notify = () => this.changes.notify();
    chat.changes.subscribe(notify);
    approvals.changes.subscribe(notify);
    automations.changes.subscribe(notify);
    services.core.changes.subscribe(() => {
      const controller = this.controller;
      if (!controller || controller === this.#attached) return;
      this.#attached = controller;
      // Cards from before a reload are history: their outcome is not announced again.
      for (const r of controller.list()) this.#announced.set(r.id, outcomeKey(r));
      controller.subscribe((r) => {
        this.#announce(r);
        notify();
      });
      globalThis.setInterval(() => void this.#refreshOpen(), REFRESH_MS);
      notify();
    });
  }

  get controller(): LimitOrderController | null {
    return this.#s.core.limits;
  }

  /** Why limit orders are not offered here, or null when they are. */
  get unavailable(): string | null {
    return this.controller ? null : this.#s.core.limitsUnavailable;
  }

  /** A reply still running, or a transfer, MetaMask request or another card at work: no Approve yet. */
  get locked(): boolean {
    return this.#chat.turnInProgress || this.#approvals.busy !== null || this.#automations.busy !== null || this.busy !== null;
  }

  /** The app never saw the user's words (an outside assistant chats with them). */
  get outsideWords(): boolean {
    return this.#s.mcp !== null;
  }

  records(): LimitRecord[] {
    return this.controller?.list() ?? [];
  }

  get(id: string): LimitRecord | null {
    return this.records().find((r) => r.id === id) ?? null;
  }

  has(id: string): boolean {
    return this.get(id) !== null;
  }

  ticked(id: string): ReadonlySet<LimitTick> {
    return this.#ticks.get(id) ?? new Set();
  }

  tick(id: string, tick: LimitTick, on: boolean): void {
    const set = new Set(this.ticked(id));
    if (on) set.add(tick);
    else set.delete(tick);
    this.#ticks.set(id, set);
    this.changes.notify();
  }

  /**
   * The Direct form: every value was typed into it by the user. Returns the new card's id, or why
   * none was made (in the controller's words).
   */
  async place(values: Readonly<Record<string, string>>): Promise<{ id: string } | { message: string }> {
    const controller = this.controller;
    if (!controller) return { message: this.unavailable ?? "Connect your wallet first." };
    try {
      const out = await controller.proposeLimitOrderFromUser(values);
      if (out.status === "awaiting_user_approval") return { id: out.proposalId };
      if (out.status === "needs_clarification") return { message: out.questions.join(" ") };
      if (out.status === "invalid") return { message: out.error.message };
      return { message: [out.message, ...out.checks.filter((c) => c.status === "fail").map((c) => c.message)].join(" ") };
    } catch (error) {
      return { message: toErrorInfo(error).message };
    } finally {
      this.changes.notify();
    }
  }

  /** The user's Approve: runs every step of the card the user saw; MetaMask asks for each. */
  async approve(id: string, digest: string): Promise<void> {
    const controller = this.controller;
    if (!controller || this.locked) return;
    this.busy = id;
    this.changes.notify();
    try {
      await controller.approve(id, digest, [...this.ticked(id)]);
    } catch (error) {
      this.#chat.append(APP, toErrorInfo(error).message);
    } finally {
      this.busy = null;
      this.#ticks.delete(id);
      this.changes.notify();
    }
  }

  dismiss(id: string): void {
    this.#safely(() => this.controller?.dismiss(id));
  }

  /** Withdraws a card a blocked chat turn made; false when it is no longer waiting. */
  withdraw(id: string): boolean {
    try {
      return this.controller?.get(id).state === "awaiting_user_approval" && this.controller.dismiss(id).state === "cancelled";
    } catch {
      return false;
    }
  }

  /** The user's Cancel on a placed order: a new card, which still needs their Approve and MetaMask. */
  async cancel(id: string, mode: "free" | "onchain"): Promise<string | null> {
    const r = this.get(id);
    if (!this.controller || this.locked || r?.kind !== "limit_order") return null;
    const out = await this.controller.proposeCancelLimitOrder({ orderId: r.uid, mode });
    if (out.status === "awaiting_user_approval") return out.proposalId;
    this.#chat.append(APP, out.status === "invalid" ? out.error.message : "The cancellation could not be prepared. Check the order's status, then try again.");
    return null;
  }

  /** Undo what a stopped order left behind (wrapped ETH, CoW's approval): a new one-step card. */
  cleanup(id: string, kind: "unwrap" | "revoke"): void {
    if (this.locked) return;
    this.#safely(() => this.controller?.proposeCleanup(id, kind));
  }

  /** The user's Check status: CoW's order book, checked against the chain. */
  async check(id: string): Promise<void> {
    const controller = this.controller;
    if (!controller || this.checking.has(id)) return;
    this.checking.add(id);
    this.changes.notify();
    try {
      await controller.refreshOrder(id);
    } catch (error) {
      this.#chat.append(APP, toErrorInfo(error).message);
    } finally {
      this.checking.delete(id);
      this.changes.notify();
    }
  }

  async #refreshOpen(): Promise<void> {
    const controller = this.controller;
    if (!controller || this.#refreshing || !controller.list().some(isLive)) return;
    this.#refreshing = true;
    try {
      await controller.refreshOpenOrders();
    } finally {
      this.#refreshing = false;
    }
  }

  #safely(work: () => unknown): void {
    try {
      work();
    } catch (error) {
      this.#chat.append(APP, toErrorInfo(error).message);
    }
    this.changes.notify();
  }

  /** One chat line per outcome, written by code. */
  #announce(r: LimitRecord): void {
    const key = outcomeKey(r);
    if (this.#announced.get(r.id) === key) return;
    this.#announced.set(r.id, key);
    const line = outcomeLine(r);
    if (line) this.#chat.append(APP, line);
  }
}
