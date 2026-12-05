import type { BudgetGuard } from "./budget-guard.js";
import type { Address, CallsStatus, TransactionWallet } from "../wallet/types.js";
import { batchMismatches } from "../batch/batch.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import {
  AccessLayerError,
  BATCH_NOT_SUPPORTED_MESSAGE,
  BATCH_STATUS_UNKNOWN_MESSAGE,
  BATCH_STATUS_UNREACHABLE_MESSAGE,
  toErrorInfo,
} from "../../shared/errors/errors.js";
import { hasFailure } from "../validation/checks.js";
import { DELEGATION_FRAMEWORK } from "../../shared/config/delegation.js";
import { ProposalLedger } from "./ledger.js";
import { ProposalRules } from "./rules.js";
import type { TransferReview, BatchReview, BatchRecord } from "./types.js";
import {
  stateChangedMessage,
  BATCH_TOGETHER_FAILED,
  BATCH_SEVERAL_TRANSACTIONS,
  BATCH_NOT_ATOMIC,
  BATCH_NOT_VERIFIED,
  BATCH_STATE_WORDS,
  TOKEN_NOT_CONFIRMED_AT_SEND,
  WALLET_CONTEXT_CHANGED,
  CHANGED_SINCE_APPROVAL,
  FINAL_CHECK_FAILED,
  EXPIRED,
  STATE_WORDS,
} from "./messages.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { FinalChecks } from "./proposal-checks/final-checks.js";
import { Proposals } from "./proposals.js";
import { sameAddress } from "../wallet/address.js";
import { BatchCards } from "./batch-cards.js";
import { BatchChecks, callOf } from "./batch-checks.js";

export interface BatchSendingOptions {
  readonly budget: BudgetGuard;
  readonly cards: BatchCards;
  readonly checks: BatchChecks;
  readonly chainReads: ChainReads;
  readonly ledger: ProposalLedger;
  readonly network: NetworkConfig;
  readonly now: () => number;
  readonly proposals: Proposals;
  readonly rules: ProposalRules;
  readonly sendChecks: FinalChecks;
  readonly sleep: (ms: number) => Promise<void>;
  readonly wallet: TransactionWallet;
  readonly trackReceipt: (id: string, options?: { pollIntervalMs?: number; timeoutMs?: number }) => Promise<TransferReview>;
  /** What earlier approved pages of the same request still take (#410); empty for a group on its own. */
  readonly reservedFor: (batch: BatchRecord) => Record<string, bigint>;
}

/**
 * Sending an approved group: the last checks, the one wallet request, following the wallet's answer
 * and comparing the transaction it sent with what was approved. Part of BatchFlow (batches.ts); split
 * out of it (#139).
 */
export class BatchSending {
  readonly #budget: BudgetGuard;
  readonly #cards: BatchCards;
  readonly #checks: BatchChecks;
  readonly #chainReads: ChainReads;
  readonly #ledger: ProposalLedger;
  readonly #network: NetworkConfig;
  readonly #now: () => number;
  readonly #proposals: Proposals;
  readonly #rules: ProposalRules;
  readonly #sendChecks: FinalChecks;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #wallet: TransactionWallet;
  readonly #trackReceipt: (id: string, options?: { pollIntervalMs?: number; timeoutMs?: number }) => Promise<TransferReview>;
  readonly #reservedFor: (batch: BatchRecord) => Record<string, bigint>;

  constructor(options: BatchSendingOptions) {
    this.#budget = options.budget;
    this.#cards = options.cards;
    this.#checks = options.checks;
    this.#chainReads = options.chainReads;
    this.#ledger = options.ledger;
    this.#network = options.network;
    this.#now = options.now;
    this.#proposals = options.proposals;
    this.#rules = options.rules;
    this.#sendChecks = options.sendChecks;
    this.#sleep = options.sleep;
    this.#wallet = options.wallet;
    this.#trackReceipt = options.trackReceipt;
    this.#reservedFor = options.reservedFor;
  }

  /**
   * Sends an approved group (the caller holds it in flight): checks every payment and the group again,
   * asks the wallet for one confirmation, then follows the answer.
   */
  async send(batch: BatchRecord, options: { pollIntervalMs?: number; timeoutMs?: number }): Promise<BatchReview> {
    if (batch.state !== "approved") {
      if (["wallet_requested", "submitted", "confirmed", "reverted"].includes(batch.state)) {
        throw new AccessLayerError("DUPLICATE_EXECUTION", "These payments were already sent to your wallet. Check the group's card or your wallet's activity list instead of sending them again.");
      }
      throw new AccessLayerError("INVALID_STATE", `This group is ${BATCH_STATE_WORDS[batch.state]}, not approved, so it cannot be sent. Approve it on its card first.`);
    }
    const records = batch.memberIds.map((id) => this.#ledger.require(id));

    // 1. Integrity: each payment is still exactly what the user approved, in this group.
    const problems: string[] = [];
    for (const r of records) {
      if (r.state !== "approved" || r.batchId !== batch.id) {
        problems.push(`A payment in this group is now ${STATE_WORDS[r.state]}.`);
      } else if (this.#now() > r.expiresAt) {
        this.#ledger.fail(r, "expired", "PROPOSAL_EXPIRED", EXPIRED);
        problems.push(EXPIRED);
      } else if (!r.approval || r.approval.digest !== r.digest || !this.#rules.transactionIntact(r)) {
        this.#ledger.fail(r, "invalidated", "APPROVAL_MISMATCH", CHANGED_SINCE_APPROVAL);
        problems.push(CHANGED_SINCE_APPROVAL);
      } else if (this.#rules.needsTokenAcknowledgement(r)) {
        this.#ledger.fail(r, "invalidated", "ACKNOWLEDGEMENT_REQUIRED", TOKEN_NOT_CONFIRMED_AT_SEND);
        problems.push(TOKEN_NOT_CONFIRMED_AT_SEND);
      }
    }
    if (problems.length === 0 && this.#checks.digestOf(batch.from, records) !== batch.digest) problems.push(CHANGED_SINCE_APPROVAL);
    if (problems.length === 0) {
      try {
        this.#checks.assertPairsComplete(records);
      } catch (err) {
        problems.push(toErrorInfo(err).message);
      }
    }
    if (problems.length) return this.#cards.abort(batch, problems);

    // 2. Every payment's own last checks, then the checks over all of them together.
    for (const r of records) {
      const approvalInGroup = r.pairedApprovalId !== undefined ? records.find((x) => x.id === r.pairedApprovalId) : undefined;
      const pairedAllowance = approvalInGroup?.intent.kind === "erc20_approve" ? BigInt(approvalInGroup.intent.amountRaw) : undefined;
      const { state, checks } = await this.#sendChecks.finalChecks(r, pairedAllowance);
      const contextChanged = !state.account || !sameAddress(state.account, r.approval!.account) || state.walletChainId !== r.approval!.chainId;
      if (hasFailure(checks) || contextChanged) {
        const details = checks.filter((x) => x.status === "fail").map((x) => x.message);
        if (contextChanged) details.unshift(WALLET_CONTEXT_CHANGED);
        this.#ledger.fail(r, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, details);
        problems.push(...details);
      }
    }
    if (problems.length) return this.#cards.abort(batch, problems);
    const support = await this.#chainReads.batchSupport(batch.from);
    if (support === "none") return this.#cards.abort(batch, [BATCH_NOT_SUPPORTED_MESSAGE], "BATCH_NOT_SUPPORTED");
    batch.support = support;
    const together = await this.#checks.together(records, batch.from, support, this.#reservedFor(batch));
    batch.checks = together.checks;
    batch.feeBoundWei = together.feeBoundWei;
    batch.balances = together.balances;
    if (hasFailure(together.checks)) {
      return this.#cards.abort(batch, together.checks.filter((x) => x.status === "fail").map((x) => x.message), "BATCH_MEMBER_CHANGED", BATCH_TOGETHER_FAILED);
    }

    // The checks above awaited the chain: a wallet or network switch (or MetaMask locking) during that
    // time changed the stored payments, and these copies must not be written over them.
    const changed = records.filter((r) => this.#ledger.get(r.id)?.state !== r.state);
    if (changed.length) return this.#cards.abort(batch, changed.map((r) => stateChangedMessage(this.#ledger.get(r.id)?.state)));

    // The spending budgets (#108), counted and recorded in one synchronous step for the whole group.
    // The shared fee is recorded with the first payment; all of them stop counting together if nothing is sent.
    const spends = this.#checks.spendsTogether(records, batch.feeBoundWei ?? null);
    const overBudget = this.#budget.reserve(
      records.map((r, i) => ({ id: r.id, spends: i === 0 ? [...this.#budget.spendsOf(r, { fee: false }), ...spends.filter((s) => s.fee)] : this.#budget.spendsOf(r, { fee: false }) })),
      "these",
    );
    if (overBudget !== null) return this.#cards.abort(batch, [overBudget], "BATCH_MEMBER_CHANGED", BATCH_TOGETHER_FAILED);

    // 3. Ask the wallet: one confirmation for all calls, atomic.
    for (const r of records) {
      this.#ledger.transition(r, "wallet_requested");
      this.#ledger.emit("wallet.sign_requested", r, "batch");
      this.#ledger.publish(r);
    }
    batch.state = "wallet_requested";
    let callsId: string;
    try {
      callsId = await this.#wallet.sendCalls!({ from: batch.from, chainId: batch.chainId, calls: records.map(callOf) });
    } catch (err) {
      const info = toErrorInfo(err);
      if (info.code === "USER_REJECTED") {
        const message = "You rejected these payments in your wallet, so none of them was sent. If that was a mistake, ask the assistant to propose them again.";
        for (const r of records) {
          this.#ledger.fail(r, "rejected_by_user", "USER_REJECTED", message);
          this.#ledger.emit("approval.rejected", r, "wallet_user_rejected");
        }
        batch.state = "rejected_by_user";
        batch.error = { code: "USER_REJECTED", message };
      } else if (info.code === "BATCH_NOT_SUPPORTED" || info.code === "BATCH_TOO_LARGE" || info.code === "BATCH_UPGRADE_REJECTED") {
        // Nothing was sent and nothing is wrong with the payments: each goes back to its own card.
        // A swap and its approval can then only go one after the other, so they are unpaired.
        for (const r of records) if (r.intent.kind === "erc20_approve") this.#proposals.unpair(r.id, r.pairedSwapId);
        this.#cards.returnToCards(batch, info.message);
        batch.state = "dissolved";
        batch.error = info;
      } else {
        const message = `Your wallet could not send these payments, so none of them was sent. ${info.message}`;
        for (const r of records) {
          this.#ledger.fail(r, "failed", info.code, message);
          this.#ledger.emit("transaction.failed", r, info.code);
        }
        batch.state = "failed";
        batch.error = { code: info.code, message };
      }
      return this.#cards.review(batch);
    }
    batch.callsId = callsId;

    // 4. Wait for the wallet's answer, then check what it sent against what was approved.
    return this.follow(batch, options);
  }

  /** Polls the wallet for a sent group's status until it is final or the time is up. */
  async follow(batch: BatchRecord, options: { pollIntervalMs?: number; timeoutMs?: number }): Promise<BatchReview> {
    const interval = options.pollIntervalMs ?? 2000;
    const deadline = this.#now() + (options.timeoutMs ?? 180_000);
    // A failed ask is not "no answer yet": if no ask ever reached the wallet, say so instead (#351).
    let reached = false;
    for (;;) {
      const status = await this.#wallet.getCallsStatus!(batch.callsId!).then(
        (x) => ((reached = true), x),
        () => null,
      );
      if (status && status.status !== "pending" && status.status !== "unknown") return this.#applyCallsStatus(batch, status, options);
      if (this.#now() >= deadline) {
        batch.error = { code: "BATCH_STATUS_UNKNOWN", message: reached ? BATCH_STATUS_UNKNOWN_MESSAGE : BATCH_STATUS_UNREACHABLE_MESSAGE };
        return this.#cards.review(batch);
      }
      await this.#sleep(interval);
    }
  }

  async #applyCallsStatus(batch: BatchRecord, status: CallsStatus, options: { pollIntervalMs?: number; timeoutMs?: number }): Promise<BatchReview> {
    const records = batch.memberIds.map((id) => this.#ledger.require(id));
    if (status.status === "not_sent") {
      const message = "Your wallet did not send these payments, so none of them was sent and no network fee was paid. Ask the assistant to propose them again if you still want them.";
      for (const r of records) {
        this.#ledger.fail(r, "failed", "RPC_ERROR", message);
        this.#ledger.emit("transaction.failed", r, "batch_not_sent");
      }
      batch.state = "failed";
      batch.error = { code: "RPC_ERROR", message };
      return this.#cards.review(batch);
    }
    const hash = status.transactionHashes[0];
    if (!hash) {
      batch.error = { code: "BATCH_STATUS_UNKNOWN", message: BATCH_STATUS_UNKNOWN_MESSAGE };
      return this.#cards.review(batch);
    }
    delete batch.error;
    if (status.transactionHashes.length > 1) batch.warnings.push(BATCH_SEVERAL_TRANSACTIONS);
    if (status.atomic === false) batch.warnings.push(BATCH_NOT_ATOMIC);
    batch.txHash = hash;
    for (const r of records) {
      r.txHash = hash;
      this.#ledger.transition(r, "submitted", `Submitted in one transaction with ${records.length - 1} other payment(s); not final until a successful receipt is observed.`);
      this.#ledger.emit("transaction.broadcast", r, "batch");
      this.#ledger.publish(r);
    }
    batch.state = "submitted";
    // The receipt from the user's own network connection decides each payment's state, not the
    // wallet's batch status.
    for (const r of records) await this.#trackReceipt(r.id, { ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}) });
    await this.#verifyBatchBroadcast(batch);
    this.#cards.settle(batch);
    return this.#cards.review(batch);
  }

  /** Reads the sent transaction back and compares it, call by call, with the approved group. */
  async #verifyBatchBroadcast(batch: BatchRecord): Promise<void> {
    if (!batch.txHash) return;
    const records = batch.memberIds.map((id) => this.#ledger.require(id));
    const observed = await this.#wallet.getTransaction(batch.txHash).catch(() => null);
    if (!observed) {
      batch.warnings.push(BATCH_NOT_VERIFIED);
      return;
    }
    const mismatches = batchMismatches(observed, {
      from: batch.from,
      chainId: batch.chainId,
      calls: records.map(callOf),
      delegator: DELEGATION_FRAMEWORK[this.#network.key]?.statelessDelegator as Address | undefined,
    });
    if (mismatches.length === 0) return;
    const message = `Your wallet sent a transaction that differs from the payments you approved (${mismatches.join(", ")}). Open your wallet's activity list now and check it, and do not send these payments again until you have.`;
    batch.error = { code: "BATCH_MISMATCH", message };
    for (const r of records) {
      if (!r.warnings.includes(message)) r.warnings.push(message);
      this.#ledger.emit("transaction.failed", r, "broadcast_mismatch");
      this.#ledger.publish(r);
    }
  }
}
