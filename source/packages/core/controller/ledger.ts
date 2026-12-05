import { AccessLayerError, type ErrorInfo } from "../../shared/errors/errors.js";
import type { AuditEvent, AuditEventType } from "../audit/events.js";
import type { SwapIntent } from "../intent/swap.js";
import type { TokenRegistry } from "../permissions/token-registry.js";
import type { Address } from "../wallet/types.js";
import { EXPIRED, stateChangedMessage } from "./messages.js";
import { ACTIVE_STATES, type ProposalRecord, type ProposalState, type ProposalStore } from "./proposal-store.js";
import type { TransferReview } from "./types.js";

export interface ProposalLedgerOptions {
  readonly store: ProposalStore;
  /** The configured network's chain ID, for audit events about the controller itself. */
  readonly chainId: number;
  /** The trusted token list: audit events say whether a proposal's token is on it. */
  readonly tokens: TokenRegistry;
  /** The review the page shows for a record; publish() sends it to every listener. */
  readonly review: (record: ProposalRecord) => TransferReview;
  readonly now: () => number;
  readonly newId: () => string;
  readonly audit: (event: AuditEvent) => void;
  /** Told about every state change after it is stored (the spending budgets follow it). */
  readonly onStateChange?: (record: ProposalRecord) => void;
}

/**
 * The only code that reads or writes proposal records (#102). Every state change goes through
 * transition() or fail(), every change the page must see through publish(), and every audit event
 * through emit(). Records handed out are copies: after an await, assertStateUnchanged() before
 * writing one back, so a cancel or invalidation made meanwhile is never undone.
 */
export class ProposalLedger {
  readonly #store: ProposalStore;
  readonly #chainId: number;
  readonly #tokens: TokenRegistry;
  readonly #review: (record: ProposalRecord) => TransferReview;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #audit: (event: AuditEvent) => void;
  readonly #listeners = new Set<(review: TransferReview) => void>();
  readonly #onStateChange: (record: ProposalRecord) => void;

  constructor(options: ProposalLedgerOptions) {
    this.#store = options.store;
    this.#chainId = options.chainId;
    this.#tokens = options.tokens;
    this.#review = options.review;
    this.#now = options.now;
    this.#newId = options.newId;
    this.#audit = options.audit;
    this.#onStateChange = options.onStateChange ?? (() => undefined);
  }

  /** A copy of the stored record, or undefined. */
  get(id: string): ProposalRecord | undefined {
    return this.#store.get(id);
  }

  /** Copies of every stored record. */
  values(): ProposalRecord[] {
    return this.#store.values();
  }

  /** Bumped on every write, so what is worked out from the records is worked out again only after a change. */
  #version = 0;
  #paid: { version: number; ids: ReadonlyMap<string, readonly string[]> } | null = null;

  #write(record: ProposalRecord): void {
    this.#store.set(record);
    this.#version++;
  }

  /**
   * The ids of confirmed transfers to each recipient (lowercase address), for the first-payment warning. Worked out
   * once per change: building each card's review read (and copied) every record again, so the approvals list took
   * 50 x 50 record copies a render and froze the page for over a second.
   */
  confirmedTransfersTo(recipient: string): readonly string[] {
    if (this.#paid?.version !== this.#version) {
      const ids = new Map<string, string[]>();
      for (const r of this.#store.values()) {
        if (r.state !== "confirmed" || (r.intent.kind !== "native_transfer" && r.intent.kind !== "erc20_transfer")) continue;
        const key = r.intent.recipient.toLowerCase();
        ids.set(key, [...(ids.get(key) ?? []), r.id]);
      }
      this.#paid = { version: this.#version, ids };
    }
    return this.#paid.ids.get(recipient.toLowerCase()) ?? [];
  }

  /** Stores the record as it is, without telling listeners (publish() does both). */
  save(record: ProposalRecord): void {
    this.#write(record);
  }

  /** Tells `listener` about every published review. Returns the function that stops it. */
  subscribe(listener: (review: TransferReview) => void): () => boolean {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  clearListeners(): void {
    this.#listeners.clear();
  }

  invalidateActive(reason: string): void {
    for (const record of this.#store.values()) {
      if (ACTIVE_STATES.includes(record.state)) this.fail(record, "invalidated", "REVALIDATION_FAILED", reason);
    }
  }

  /**
   * Payments of a batch that is still being made: their time does not run out on the timer meanwhile. Checking each
   * payment reads the chain, so 45 of them took over five minutes and the first cards expired before the user could
   * see the group (live, invoice 2041). release() gives them their full time from when the batch is ready.
   */
  readonly #held = new Set<string>();

  hold(id: string): void {
    this.#held.add(id);
  }

  /** Ends the hold; each record still waiting expires `ttl` from now, as if made now. */
  release(ids: readonly string[], ttl: number): void {
    for (const id of ids) {
      this.#held.delete(id);
      const record = this.#store.get(id);
      if (record?.state !== "awaiting_user_approval") continue;
      record.expiresAt = this.#now() + ttl;
      this.publish(record);
    }
  }

  /** Cards still waiting past their time expire now, so every view says so at once. Returns their ids. */
  expireDue(): string[] {
    const expired: string[] = [];
    for (const record of this.#store.values()) {
      if (record.state !== "awaiting_user_approval" || this.#held.has(record.id) || this.#now() <= record.expiresAt) continue;
      this.fail(record, "expired", "PROPOSAL_EXPIRED", EXPIRED);
      expired.push(record.id);
    }
    return expired;
  }

  assertNotExpired(record: ProposalRecord): void {
    if (this.#now() > record.expiresAt) {
      this.fail(record, "expired", "PROPOSAL_EXPIRED", EXPIRED);
      throw new AccessLayerError("PROPOSAL_EXPIRED", EXPIRED);
    }
  }

  fail(record: ProposalRecord, state: ProposalState, code: ErrorInfo["code"], message: string, details: readonly string[] = []): void {
    record.error = details.length ? { code, message, details } : { code, message };
    this.transition(record, state, message);
    this.publish(record);
  }

  transition(record: ProposalRecord, state: ProposalState, reason?: string): void {
    record.state = state;
    record.history.push(reason !== undefined ? { state, at: this.#now(), reason } : { state, at: this.#now() });
    this.#write(record);
    this.#onStateChange(record);
  }

  /**
   * Throws, without writing, when the stored record left the state this copy was read in. Records
   * are copies, so writing this one back would silently undo a cancel or invalidation made while
   * an approve or execute was waiting on the wallet or the chain.
   */
  assertStateUnchanged(record: ProposalRecord): void {
    const stored = this.#store.get(record.id);
    if (stored && stored.state === record.state) return;
    throw new AccessLayerError("INVALID_STATE", stateChangedMessage(stored?.state));
  }

  /** An audit event about the controller itself rather than one proposal. */
  emitSession(type: AuditEventType, reasonCode: string): void {
    try {
      this.#audit({
        schemaVersion: "1.0",
        eventId: this.#newId(),
        occurredAt: new Date(this.#now()).toISOString(),
        type,
        requestId: "controller",
        chainId: this.#chainId,
        reasonCode,
      });
    } catch {
      // Audit sinks must not break the transaction flow.
    }
  }

  require(id: string): ProposalRecord {
    const record = typeof id === "string" ? this.#store.get(id) : undefined;
    if (!record) throw new AccessLayerError("PROPOSAL_NOT_FOUND", "There is no such proposal; it may be from before the page was reloaded. Ask the assistant to propose it again.");
    return record;
  }

  publish(record: ProposalRecord): TransferReview {
    this.#write(record);
    const review = this.#review(record);
    for (const listener of this.#listeners) listener(review);
    return review;
  }

  emit(type: AuditEventType, record: ProposalRecord, reasonCode?: string): void {
    const event: AuditEvent = {
      schemaVersion: "1.0",
      eventId: this.#newId(),
      occurredAt: new Date(this.#now()).toISOString(),
      type,
      requestId: record.id,
      chainId: record.transaction.chainId,
      transactionDigest: record.digest,
      ...(record.txHash ? { transactionHash: record.txHash } : {}),
      ...(reasonCode ? { reasonCode } : {}),
      ...(record.intent.kind === "erc20_transfer" || record.intent.kind === "erc20_revoke"
        ? { tokenAddress: record.intent.token as Address, tokenListed: this.#tokens.resolve(record.intent.token).status === "listed" }
        : record.intent.kind === "uniswap_swap"
          ? swapAuditToken(record.intent, (a) => this.#isListed(a))
          : record.intent.kind === "erc20_approve"
            ? { tokenAddress: record.intent.token as Address, tokenListed: this.#isListed(record.intent.token) }
            : {}),
    };
    try {
      this.#audit(event);
    } catch {
      // Audit sinks must not break the transaction flow.
    }
  }

  #isListed(address: string): boolean {
    return this.#tokens.resolve(address).status === "listed";
  }
}

function swapAuditToken(intent: SwapIntent, isListed: (address: string) => boolean): { tokenAddress: Address; tokenListed: boolean } {
  const token = intent.tokenOut !== "ETH" ? intent.tokenOut : intent.tokenIn;
  return { tokenAddress: token as Address, tokenListed: isListed(token) };
}
