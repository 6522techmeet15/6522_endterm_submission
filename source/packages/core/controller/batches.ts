import type { BudgetGuard } from "./budget-guard.js";
import type { AtomicBatchSupport, TransactionWallet } from "../wallet/types.js";
import { MAX_BATCH_CALLS, MAX_REQUEST_PAYMENTS } from "../batch/batch.js";
import { ETH_ASSET } from "../batch/feasibility.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { AccessLayerError, BATCH_NOT_SUPPORTED_MESSAGE, toErrorInfo } from "../../shared/errors/errors.js";
import type { IntentField } from "../intent/layer.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import { hasFailure } from "../validation/checks.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";
import type { ProposalIntent } from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import { ProposalRules } from "./rules.js";
import type { TransferReview, BatchReview, BatchRecord, BatchRequestRecord } from "./types.js";
import type { ProposalRecord } from "./proposal-store.js";
import {
  BATCH_BEING_SENT,
  BATCH_CHANGED_SINCE_SHOWN,
  BATCH_STATE_WORDS,
  LEFT_OUT_OF_GROUP,
  NOT_CONNECTED_NOTHING_SENT,
  REQUEST_CANCELLED,
  REQUEST_EXPIRED,
  REQUEST_STOPPED,
  WALLET_CONTEXT_CHANGED,
  STATE_WORDS,
} from "./messages.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { FinalChecks } from "./proposal-checks/final-checks.js";
import { ProposalSending } from "./sending.js";
import { Proposals } from "./proposals.js";
import { sameAddress } from "../wallet/address.js";
import { BatchCards } from "./batch-cards.js";
import { BatchChecks, spendsOf } from "./batch-checks.js";
import { BatchSending } from "./batch-sending.js";

export interface BatchFlowOptions {
  readonly budget: BudgetGuard;
  readonly batches: Map<string, BatchRecord>;
  readonly chainReads: ChainReads;
  readonly inFlight: Set<string>;
  readonly ledger: ProposalLedger;
  readonly network: NetworkConfig;
  readonly newId: () => string;
  readonly now: () => number;
  readonly policy: () => SpendingPolicy;
  readonly proposals: Proposals;
  readonly reviews: ReviewBuilder;
  readonly rules: ProposalRules;
  readonly sendChecks: FinalChecks;
  readonly sending: ProposalSending;
  readonly sleep: (ms: number) => Promise<void>;
  readonly uniswap: UniswapConfig | undefined;
  readonly wallet: TransactionWallet;
  readonly trackReceipt: (id: string, options?: { pollIntervalMs?: number; timeoutMs?: number }) => Promise<TransferReview>;
  readonly refreshStatus: (id: string) => Promise<TransferReview>;
}

/**
 * Payments sent together as one all-or-nothing transaction (EIP-5792), from the group's creation to
 * its settled state (#102): every payment is checked on its own and the group as a whole; the user
 * approves the group's digest; the wallet sends one batch; the result is checked against what was
 * approved. A group that fails returns its payments to their own cards.
 *
 * This class makes, approves and ends groups. Its parts (#139): BatchChecks (batch-checks.ts) checks a
 * group as a whole, BatchCards (batch-cards.ts) shows it and returns its payments to their cards, and
 * BatchSending (batch-sending.ts) sends it and follows the wallet's answer.
 */
export class BatchFlow {
  readonly #batches: Map<string, BatchRecord>;
  readonly #chainReads: ChainReads;
  readonly #inFlight: Set<string>;
  readonly #ledger: ProposalLedger;
  readonly #network: NetworkConfig;
  readonly #newId: () => string;
  readonly #now: () => number;
  readonly #proposals: Proposals;
  readonly #rules: ProposalRules;
  readonly #sending: ProposalSending;
  readonly #wallet: TransactionWallet;
  readonly #refreshStatus: (id: string) => Promise<TransferReview>;
  readonly #checks: BatchChecks;
  readonly #cards: BatchCards;
  readonly #batchSending: BatchSending;
  /** Requests of more than MAX_BATCH_CALLS payments, sent page by page (#410). */
  readonly #requests = new Map<string, BatchRequestRecord>();

  constructor(options: BatchFlowOptions) {
    this.#batches = options.batches;
    this.#chainReads = options.chainReads;
    this.#inFlight = options.inFlight;
    this.#ledger = options.ledger;
    this.#network = options.network;
    this.#newId = options.newId;
    this.#now = options.now;
    this.#proposals = options.proposals;
    this.#rules = options.rules;
    this.#sending = options.sending;
    this.#wallet = options.wallet;
    this.#refreshStatus = options.refreshStatus;
    this.#checks = new BatchChecks({
      budget: options.budget,
      network: options.network,
      policy: options.policy,
      rules: options.rules,
      uniswap: options.uniswap,
      wallet: options.wallet,
    });
    this.#cards = new BatchCards({
      ledger: options.ledger,
      proposals: options.proposals,
      reviews: options.reviews,
      rules: options.rules,
      requests: this.#requests,
      assetsOf: (records) => this.#checks.assetsOf(records),
    });
    this.#batchSending = new BatchSending({
      budget: options.budget,
      cards: this.#cards,
      checks: this.#checks,
      chainReads: options.chainReads,
      ledger: options.ledger,
      network: options.network,
      now: options.now,
      proposals: options.proposals,
      rules: options.rules,
      sendChecks: options.sendChecks,
      sleep: options.sleep,
      wallet: options.wallet,
      trackReceipt: options.trackReceipt,
      reservedFor: (batch) => this.#reservedFor(batch),
    });
  }

  /* ---------------------------------------------------------------- batches (EIP-5792), trusted UI only */

  /**
   * Whether the connected wallet can send an all-or-nothing batch from this account here. `none`
   * when the wallet does not offer it, cannot say, or the account's code points anywhere but the
   * pinned MetaMask delegator. Read-only.
   */
  async batchSupport(): Promise<AtomicBatchSupport> {
    const account = await this.#wallet.getAccount().catch(() => null);
    return account ? this.#chainReads.batchSupport(account) : "none";
  }

  /**
   * Groups payments that are each waiting for approval into one batch for one wallet confirmation.
   * Only the user (trusted UI) makes a batch; the agent port has no batch method. Each payment keeps
   * every check it already passed; the batch adds checks over all of them together.
   */
  /**
   * `by: "turn"`: the page grouped the payments of one chat turn by itself, so the user sees one card
   * and one MetaMask confirmation for what they asked in one message. It is still only an
   * arrangement: the user checks and sends it, or cancels it and sends each on its own.
   */
  async createBatch(ids: readonly string[], options: { readonly by?: "user" | "turn" } = {}): Promise<BatchReview> {
    return this.createBatchBy(ids, options.by ?? "user");
  }

  async createBatchBy(ids: readonly string[], createdBy: BatchRecord["createdBy"]): Promise<BatchReview> {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) {
      throw new AccessLayerError("BATCH_INVALID", "The same payment was picked twice. Pick each payment once, then try again.");
    }
    if (ids.length < 2) throw new AccessLayerError("BATCH_INVALID", "Pick at least two payments to send together.");
    if (ids.length > MAX_REQUEST_PAYMENTS) {
      throw new AccessLayerError("BATCH_TOO_LARGE", `This app sends at most ${MAX_REQUEST_PAYMENTS} payments in one request. Pick ${MAX_REQUEST_PAYMENTS} or fewer, then try again.`);
    }
    const records = this.#validate(ids);
    // A request is sent in pages, and a swap and its approval must never land on different pages.
    if (ids.length > MAX_BATCH_CALLS && records.some((r) => r.intent.kind !== "native_transfer" && r.intent.kind !== "erc20_transfer")) {
      throw new AccessLayerError("BATCH_TOO_LARGE", `Only payments can go in a request of more than ${MAX_BATCH_CALLS}. Send swaps and approvals from their own cards.`);
    }
    // A payment belongs to one open group at a time: older groups that are not approved yet end.
    for (const other of this.#batches.values()) {
      if (other.state === "awaiting_user_approval" && other.memberIds.some((id) => ids.includes(id))) other.state = "dissolved";
    }
    for (const req of this.#requests.values()) req.queue = req.queue.filter((id) => !ids.includes(id));
    if (ids.length <= MAX_BATCH_CALLS) return this.#makePage(records, createdBy, undefined);
    const request: BatchRequestRecord = { id: this.#newId(), createdBy, total: ids.length, queue: [...ids], pageIds: [], state: "open" };
    this.#requests.set(request.id, request);
    try {
      return await this.#nextPage(request, true);
    } catch (err) {
      // Nothing was shown yet: the request is dropped and every payment keeps its own card.
      this.#requests.delete(request.id);
      throw err;
    }
  }

  /** The payments of a new group or page, each checked as its own card would be before it may join. */
  #validate(ids: readonly string[]): ProposalRecord[] {
    const records = ids.map((id) => this.#ledger.require(id));
    for (const r of records) {
      if (r.state !== "awaiting_user_approval") {
        throw new AccessLayerError("INVALID_STATE", `One of these payments is already ${STATE_WORDS[r.state]}. Pick only payments that are waiting for your approval.`);
      }
      // Only kinds whose group behaviour has been worked out and tested. A new kind (for example a
      // revoke) stays out of groups until someone adds it here on purpose.
      if (!GROUPABLE_KINDS.includes(r.intent.kind)) {
        throw new AccessLayerError("BATCH_INVALID", "This kind of transaction cannot be sent in a group yet. Send it from its own card.");
      }
      this.#ledger.assertNotExpired(r);
      if (hasFailure(r.checks)) {
        throw new AccessLayerError("BATCH_INVALID", "One of these payments failed its safety checks, so it cannot be sent. Leave it out of the group, then try again.");
      }
    }
    const from = records[0]!.transaction.from;
    if (records.some((r) => !sameAddress(r.transaction.from, from) || r.transaction.chainId !== this.#network.chainId)) {
      throw new AccessLayerError("BATCH_INVALID", "These payments are from different accounts or networks, so they cannot be sent together. Group only payments from one account on this network.");
    }
    // MetaMask refuses a call into one of the user's own accounts that carries data.
    if (records.some((r) => sameAddress(r.transaction.to, from) && r.transaction.data !== "0x")) {
      throw new AccessLayerError("BATCH_INVALID", "Your wallet does not allow one of these payments inside a group. Send it from its own card.");
    }
    this.#checks.assertPairsComplete(records);
    return records;
  }

  /** One group (a whole request of up to MAX_BATCH_CALLS, or one page of a larger one), checked together. */
  async #makePage(records: readonly ProposalRecord[], createdBy: BatchRecord["createdBy"], request: BatchRequestRecord | undefined): Promise<BatchReview> {
    const from = records[0]!.transaction.from;
    const support = await this.#chainReads.batchSupport(from);
    if (support === "none") throw new AccessLayerError("BATCH_NOT_SUPPORTED", BATCH_NOT_SUPPORTED_MESSAGE);
    const id = this.#newId();
    const { checks, feeBoundWei, balances } = await this.#checks.together(records, from, support, request ? this.#reserved(request, id) : {});
    const batch: BatchRecord = {
      id,
      createdBy,
      state: "awaiting_user_approval",
      memberIds: records.map((r) => r.id),
      from,
      chainId: this.#network.chainId,
      digest: this.#checks.digestOf(from, records),
      createdAt: this.#now(),
      support,
      checks,
      feeBoundWei,
      balances,
      ...(request ? { requestId: request.id } : {}),
      warnings: [],
    };
    this.#batches.set(batch.id, batch);
    request?.pageIds.push(batch.id);
    return this.#cards.review(batch);
  }

  /**
   * The request's next page: the next payments of its queue still waiting, split evenly over the pages
   * left so the last page is not a single payment. Checked against the balances left after the pages
   * already approved. A payment of the queue that expired ends the whole request.
   */
  async #nextPage(request: BatchRequestRecord, first = false): Promise<BatchReview> {
    const expired = request.queue.some((id) => {
      const r = this.#ledger.get(id);
      return r?.state === "expired" || (r?.state === "awaiting_user_approval" && this.#now() > r.expiresAt);
    });
    if (expired) {
      this.#stopRequest(request, REQUEST_EXPIRED);
      throw new AccessLayerError("PROPOSAL_EXPIRED", REQUEST_EXPIRED);
    }
    request.queue = request.queue.filter((id) => this.#ledger.get(id)?.state === "awaiting_user_approval");
    const pagesLeft = Math.ceil(request.queue.length / MAX_BATCH_CALLS);
    const take = request.queue.slice(0, Math.ceil(request.queue.length / Math.max(pagesLeft, 1)));
    if (take.length === 0) {
      request.state = "done";
      throw new AccessLayerError("INVALID_STATE", "Every payment of this request was already sent or ended, so there is nothing left to approve. Check Activity for each one.");
    }
    request.queue = request.queue.filter((id) => !take.includes(id));
    if (request.queue.length === 0) request.state = "done";
    try {
      return await this.#makePage(this.#validate(take), request.createdBy, request);
    } catch (err) {
      if (first) throw err;
      for (const id of take) this.#proposals.cancelQuietly(id, REQUEST_STOPPED);
      this.#stopRequest(request, `The next payments of this request could not be put on a card, so they were not sent: ${toErrorInfo(err).message}`);
      throw err;
    }
  }

  /** Ends a request: every payment still in its queue is cancelled; pages already approved still go out. */
  #stopRequest(request: BatchRequestRecord, reason: string): void {
    if (request.state === "stopped") return;
    request.state = "stopped";
    for (const id of request.queue) this.#proposals.cancelQuietly(id, reason);
    request.queue = [];
  }

  /**
   * After a page ended: a confirmed page brings the next one; a page that failed, was rejected or ended
   * unsent stops the rest. Returns the next page's review when one was made.
   */
  async #continueRequest(batch: BatchRecord): Promise<BatchReview | undefined> {
    const request = batch.requestId !== undefined ? this.#requests.get(batch.requestId) : undefined;
    if (!request || request.state !== "open" || request.pageIds.at(-1) !== batch.id) return undefined;
    if (batch.state === "confirmed") return this.#nextPage(request).catch(() => undefined);
    if (["failed", "reverted", "rejected_by_user", "dissolved"].includes(batch.state)) this.#stopRequest(request, REQUEST_STOPPED);
    return undefined;
  }

  /**
   * Pages whose payments expired end their whole request, and a page that ended without being sent
   * (withdrawn, invalidated) stops the rest. Run whenever groups are read, so every view agrees.
   */
  #sweepRequests(): void {
    for (const request of this.#requests.values()) {
      if (request.state === "stopped") continue;
      const page = this.#batches.get(request.pageIds.at(-1) ?? "");
      if (!page) continue;
      if (page.state === "awaiting_user_approval" && page.memberIds.some((id) => this.#ledger.get(id)?.state === "expired")) {
        for (const id of page.memberIds) this.#proposals.cancelQuietly(id, REQUEST_EXPIRED);
        page.state = "dissolved";
        this.#stopRequest(request, REQUEST_EXPIRED);
      } else if (request.state === "open" && ["failed", "reverted", "rejected_by_user", "dissolved"].includes(page.state)) {
        this.#stopRequest(request, REQUEST_STOPPED);
      }
    }
  }

  /** What the request's other approved pages, not confirmed yet, will still take from each asset. */
  #reserved(request: BatchRequestRecord, exceptId: string): Record<string, bigint> {
    const out: Record<string, bigint> = {};
    for (const pageId of request.pageIds) {
      const page = this.#batches.get(pageId);
      if (!page || page.id === exceptId || !["approved", "wallet_requested", "submitted"].includes(page.state)) continue;
      for (const id of page.memberIds) {
        const r = this.#ledger.get(id);
        if (!r || r.state === "confirmed") continue;
        for (const x of spendsOf(r)) out[x.asset] = (out[x.asset] ?? 0n) + x.amount;
      }
      if (page.feeBoundWei !== null) out[ETH_ASSET] = (out[ETH_ASSET] ?? 0n) + page.feeBoundWei;
    }
    return out;
  }

  #reservedFor(batch: BatchRecord): Record<string, bigint> {
    const request = batch.requestId !== undefined ? this.#requests.get(batch.requestId) : undefined;
    return request ? this.#reserved(request, batch.id) : {};
  }

  getBatch(batchId: string): BatchReview {
    this.#sweepRequests();
    return this.#cards.review(this.#requireBatch(batchId));
  }

  listBatches(): BatchReview[] {
    this.#sweepRequests();
    return [...this.#batches.values()].map((b) => this.#cards.review(b));
  }

  /** Ends a group that was not sent yet; its payments go back to their own cards. */
  cancelBatch(batchId: string): BatchReview {
    const batch = this.#requireBatch(batchId);
    if (batch.state !== "awaiting_user_approval" && batch.state !== "approved") {
      throw new AccessLayerError("INVALID_STATE", `This group is already ${BATCH_STATE_WORDS[batch.state]}, so it cannot be cancelled.`);
    }
    if (this.#inFlightBatch(batch)) throw new AccessLayerError("DUPLICATE_EXECUTION", BATCH_BEING_SENT);
    // A page of a request: "Cancel remaining" ends this page and every page after it, unsent.
    const request = batch.requestId !== undefined ? this.#requests.get(batch.requestId) : undefined;
    if (request && batch.state === "awaiting_user_approval") {
      for (const id of batch.memberIds) this.#proposals.cancelQuietly(id, REQUEST_CANCELLED);
      this.#stopRequest(request, REQUEST_CANCELLED);
      batch.state = "dissolved";
      return this.#cards.review(batch);
    }
    for (const id of batch.memberIds) {
      const r = this.#ledger.get(id);
      if (r && (r.pairedSwapId !== undefined || r.pairedApprovalId !== undefined)) {
        this.#proposals.cancelQuietly(id, "The group with this swap and its approval was cancelled, so neither was sent. Ask the assistant for the swap again if you still want it.");
      }
    }
    this.#cards.returnToCards(batch, "The group was cancelled before anything was sent. Approve this payment on its own card if you still want it.");
    batch.state = "dissolved";
    return this.#cards.review(batch);
  }

  /**
   * The user's approval of a whole group. `displayedDigest` must be the digest of the group card the
   * user was shown, and each payment needs the same ticks its own card would need
   * (`confirmedFields[id]`). Either every payment is approved or none is.
   *
   * `selectedIds`: the payments the user left ticked (#410), in any order; omitted, all of them. The
   * others are recorded as rejected, and the group is checked again with only the ticked ones before
   * anything is approved.
   */
  async approveBatch(
    batchId: string,
    displayedDigest: string,
    confirmedFields: Readonly<Record<string, readonly IntentField[]>> = {},
    selectedIds?: readonly string[],
  ): Promise<BatchReview> {
    const batch = this.#requireBatch(batchId);
    // Held while the wallet is asked, so a cancel in between cannot be overwritten by this approval.
    if (this.#inFlightBatch(batch)) throw new AccessLayerError("DUPLICATE_EXECUTION", BATCH_BEING_SENT);
    const keys = [batch.id, ...batch.memberIds];
    for (const k of keys) this.#inFlight.add(k);
    try {
      return await this.#approveBatch(batch, displayedDigest, confirmedFields, selectedIds);
    } finally {
      for (const k of keys) this.#inFlight.delete(k);
    }
  }

  async #approveBatch(
    batch: BatchRecord,
    displayedDigest: string,
    confirmedFields: Readonly<Record<string, readonly IntentField[]>>,
    selectedIds: readonly string[] | undefined,
  ): Promise<BatchReview> {
    if (batch.state !== "awaiting_user_approval") {
      throw new AccessLayerError("INVALID_STATE", `This group is already ${BATCH_STATE_WORDS[batch.state]}, so it cannot be approved again. Make a new group if you still want to send these together.`);
    }
    const all = batch.memberIds.map((id) => this.#ledger.require(id));
    if (displayedDigest !== batch.digest || this.#checks.digestOf(batch.from, all) !== batch.digest || all.some((r) => !this.#rules.transactionIntact(r))) {
      batch.state = "dissolved";
      throw new AccessLayerError("APPROVAL_MISMATCH", BATCH_CHANGED_SINCE_SHOWN);
    }
    const picked = selectedIds === undefined ? undefined : new Set(selectedIds);
    if (picked && (!Array.isArray(selectedIds) || picked.size !== selectedIds.length || [...picked].some((id) => !batch.memberIds.includes(id)))) {
      throw new AccessLayerError("BATCH_INVALID", "Pick payments from this group's card only, each once.");
    }
    if (picked?.size === 0) throw new AccessLayerError("BATCH_INVALID", "Tick at least one payment to send, or cancel the group.");
    const records = picked ? all.filter((r) => picked.has(r.id)) : all;
    const leftOut = all.filter((r) => !records.includes(r));
    if (leftOut.length === 0 && hasFailure(batch.checks)) {
      throw new AccessLayerError("BATCH_INVALID", "These payments together failed a check, listed on the group's card. Untick the payments that cannot be paid, or send them one at a time.");
    }
    try {
      for (const r of records) this.#sending.assertApprovable(r, r.digest, confirmedFields[r.id] ?? []);
    } catch (err) {
      // A payment that changed state (expired, stopped) ends the group; a missing tick or a running
      // first-payment wait leaves it open so the user can fix that and approve again.
      if (batch.memberIds.some((id) => this.#ledger.get(id)?.state !== "awaiting_user_approval")) batch.state = "dissolved";
      throw err;
    }
    if (leftOut.length > 0) {
      // Only the ticked payments, checked together again: the user approves what they can afford.
      this.#checks.assertPairsComplete(records);
      const together = await this.#checks.together(records, batch.from, batch.support, this.#reservedFor(batch));
      if (hasFailure(together.checks)) {
        throw new AccessLayerError(
          "BATCH_INVALID",
          "The ticked payments together still fail a check, so nothing was approved. Untick more payments, or send them one at a time.",
          together.checks.filter((x) => x.status === "fail").map((x) => x.message),
        );
      }
      if (batch.state !== "awaiting_user_approval" || records.some((r) => this.#ledger.get(r.id)?.state !== "awaiting_user_approval")) {
        throw new AccessLayerError("INVALID_STATE", BATCH_CHANGED_SINCE_SHOWN);
      }
      for (const r of leftOut) {
        const stored = this.#ledger.get(r.id);
        if (!stored || stored.state !== "awaiting_user_approval") continue;
        this.#ledger.transition(stored, "cancelled", LEFT_OUT_OF_GROUP);
        this.#ledger.emit("approval.rejected", stored, "user_left_out_of_group");
        this.#ledger.publish(stored);
      }
      batch.memberIds = records.map((r) => r.id);
      batch.digest = this.#checks.digestOf(batch.from, records);
      batch.checks = together.checks;
      batch.feeBoundWei = together.feeBoundWei;
      batch.balances = together.balances;
    }
    const [account, chainId] = await Promise.all([this.#wallet.getAccount(), this.#chainReads.safeChainId()]);
    // `records` are copies taken before the await: a cancel or invalidation meanwhile must win (#404).
    try {
      for (const r of records) this.#ledger.assertStateUnchanged(r);
    } catch (err) {
      batch.state = "dissolved";
      throw err;
    }
    if (!account || !sameAddress(account, batch.from) || chainId !== batch.chainId) {
      batch.state = "dissolved";
      throw new AccessLayerError("REVALIDATION_FAILED", !account ? NOT_CONNECTED_NOTHING_SENT : WALLET_CONTEXT_CHANGED);
    }
    for (const r of records) {
      r.approval = { digest: r.digest, approvedAt: this.#now(), account, chainId, confirmedFields: [...(confirmedFields[r.id] ?? [])] };
      r.batchId = batch.id;
      this.#ledger.transition(r, "approved", `Approved together with ${records.length - 1} other payment(s).`);
      this.#ledger.emit("approval.granted", r, "batch");
      this.#ledger.publish(r);
    }
    batch.state = "approved";
    return this.#cards.review(batch);
  }

  /**
   * Sends an approved group as one all-or-nothing transaction. Every payment is checked again
   * against fresh chain state, and the group as a whole too; if anything fails, nothing is sent.
   * Then waits for the wallet's answer and compares the transaction it sent, call by call, with
   * what the user approved. Never callable from the agent port.
   */
  async executeBatch(batchId: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<BatchReview> {
    const batch = this.#requireBatch(batchId);
    if (this.#inFlightBatch(batch)) throw new AccessLayerError("DUPLICATE_EXECUTION", BATCH_BEING_SENT);
    const keys = [batch.id, ...batch.memberIds];
    for (const k of keys) this.#inFlight.add(k);
    try {
      await this.#batchSending.send(batch, options);
    } finally {
      for (const k of keys) this.#inFlight.delete(k);
    }
    // The next page of a request comes only once this one is confirmed; a failed page stops the rest.
    await this.#continueRequest(batch);
    return this.#cards.review(batch);
  }

  /** Asks the wallet again about a group whose answer was still open, and reads receipts. */
  async refreshBatch(batchId: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<BatchReview> {
    const batch = this.#requireBatch(batchId);
    if (this.#inFlightBatch(batch)) return this.#cards.review(batch);
    if (batch.state === "wallet_requested" && batch.callsId !== undefined) await this.#batchSending.follow(batch, { timeoutMs: 0, ...options });
    else if (batch.state === "submitted") {
      for (const id of batch.memberIds) await this.#refreshStatus(id);
      this.#cards.settle(batch);
    }
    await this.#continueRequest(batch);
    return this.#cards.review(batch);
  }

  #inFlightBatch(batch: BatchRecord): boolean {
    return this.#inFlight.has(batch.id) || batch.memberIds.some((id) => this.#inFlight.has(id));
  }

  #requireBatch(batchId: string): BatchRecord {
    const batch = typeof batchId === "string" ? this.#batches.get(batchId) : undefined;
    if (!batch) throw new AccessLayerError("PROPOSAL_NOT_FOUND", "There is no such group of payments; it may be from before the page was reloaded. Pick the payments again.");
    return batch;
  }
}

/** Intent kinds a group may hold. An approval only with its own swap (see BatchChecks.assertPairsComplete). */
const GROUPABLE_KINDS: readonly ProposalIntent["kind"][] = ["native_transfer", "erc20_transfer", "uniswap_swap", "erc20_approve"];
