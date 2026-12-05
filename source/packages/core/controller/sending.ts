import type { BudgetGuard } from "./budget-guard.js";
import type { Hex, TransactionWallet } from "../wallet/types.js";
import { AccessLayerError, toErrorInfo } from "../../shared/errors/errors.js";
import type { IntentField } from "../intent/layer.js";
import { hasFailure } from "../validation/checks.js";
import type { ProposalRecord } from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import { ProposalRules } from "./rules.js";
import type { TransferReview } from "./types.js";
import {
  APPROVAL_ONLY_WITH_SWAP,
  IN_A_BATCH,
  ACKNOWLEDGEMENT_REQUIRED,
  TOKEN_NOT_CONFIRMED_AT_SEND,
  NOT_CONNECTED,
  WALLET_CONTEXT_CHANGED,
  CHANGED_SINCE_SHOWN,
  CHANGED_SINCE_APPROVAL,
  FINAL_CHECK_FAILED,
  STATE_WORDS,
} from "./messages.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { FinalChecks } from "./proposal-checks/final-checks.js";
import { sameAddress } from "../wallet/address.js";

export interface ProposalSendingOptions {
  readonly budget: BudgetGuard;
  readonly chainReads: ChainReads;
  readonly inFlight: Set<string>;
  readonly ledger: ProposalLedger;
  readonly now: () => number;
  readonly reviews: ReviewBuilder;
  readonly rules: ProposalRules;
  readonly sendChecks: FinalChecks;
  readonly wallet: TransactionWallet;
}

/**
 * Approving and sending one proposal (#102). approve() records the user's approval of exactly the
 * review they saw (digest, ticks, token acknowledgement, first-payment wait, a dollar price that still
 * holds). execute() sends it once, under the shared send lock: every check again against fresh chain
 * state, then the wallet's own confirmation, then a comparison of what the wallet broadcast. Never
 * reachable from the agent port.
 */
export class ProposalSending {
  readonly #budget: BudgetGuard;
  readonly #chainReads: ChainReads;
  readonly #inFlight: Set<string>;
  readonly #ledger: ProposalLedger;
  readonly #now: () => number;
  readonly #reviews: ReviewBuilder;
  readonly #rules: ProposalRules;
  readonly #sendChecks: FinalChecks;
  readonly #wallet: TransactionWallet;

  constructor(options: ProposalSendingOptions) {
    this.#budget = options.budget;
    this.#chainReads = options.chainReads;
    this.#inFlight = options.inFlight;
    this.#ledger = options.ledger;
    this.#now = options.now;
    this.#reviews = options.reviews;
    this.#rules = options.rules;
    this.#sendChecks = options.sendChecks;
    this.#wallet = options.wallet;
  }

  /**
   * Records that the user was shown, and accepted, that this transfer's token is NOT on the app's
   * trusted token list. Required before `approve` for such a token; it is bound to the digest the
   * user was shown. Trusted UI only: it is not on the agent port, so a model cannot call it.
   */
  acknowledgeUntrustedToken(id: string, displayedDigest: string): TransferReview {
    const record = this.#ledger.require(id);
    if (record.state !== "awaiting_user_approval") {
      throw new AccessLayerError("INVALID_STATE", `This is already ${STATE_WORDS[record.state]}, so its token can no longer be confirmed. Ask the assistant for a new one if you still want it.`);
    }
    this.#ledger.assertNotExpired(record);
    if (!this.#rules.isUntrustedTokenTransfer(record)) {
      throw new AccessLayerError("INVALID_STATE", "This token is on the app's trusted list, so it needs no confirmation. Press Proceed when you are ready.");
    }
    if (displayedDigest !== record.digest || !this.#rules.transactionIntact(record)) {
      this.#ledger.fail(record, "invalidated", "APPROVAL_MISMATCH", CHANGED_SINCE_SHOWN);
      throw new AccessLayerError("APPROVAL_MISMATCH", CHANGED_SINCE_SHOWN);
    }
    record.untrustedTokenAck = { digest: record.digest, at: this.#now() };
    this.#ledger.emit("approval.untrusted_token_acknowledged", record);
    return this.#ledger.publish(record);
  }

  /**
   * Records the user's explicit approval. `displayedDigest` must be the digest of the review the
   * user was shown; any difference means the user approved something else.
   */
  async approve(id: string, displayedDigest: string, confirmedFields: readonly IntentField[] = []): Promise<TransferReview> {
    const record = this.#ledger.require(id);
    if (record.pairedSwapId !== undefined) throw new AccessLayerError("INVALID_STATE", APPROVAL_ONLY_WITH_SWAP);
    this.assertApprovable(record, displayedDigest, confirmedFields);
    const [account, chainId] = await Promise.all([this.#wallet.getAccount(), this.#chainReads.safeChainId()]);
    // `record` is a copy taken before the await: a cancel or blocked-turn withdrawal meanwhile must win.
    this.#ledger.assertStateUnchanged(record);
    if (!account || !sameAddress(account, record.transaction.from) || chainId !== record.transaction.chainId) {
      const message = !account ? `${NOT_CONNECTED} Nothing was sent.` : WALLET_CONTEXT_CHANGED;
      this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", message);
      throw new AccessLayerError("REVALIDATION_FAILED", message);
    }
    // A dollar amount: the price it was worked out at must still hold when the user approves it.
    if (record.conversion) {
      const price = await this.#chainReads.priceStillHolds(record.conversion);
      this.#ledger.assertStateUnchanged(record);
      if (price.status === "fail") {
        this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, [price.message]);
        throw new AccessLayerError("REVALIDATION_FAILED", FINAL_CHECK_FAILED, [price.message]);
      }
    }
    // An ENS name: it must still point to the recipient the user saw (#180).
    if (record.ens && (record.intent.kind === "native_transfer" || record.intent.kind === "erc20_transfer")) {
      const ens = await this.#chainReads.ensStillResolves(record.ens, record.intent.recipient);
      this.#ledger.assertStateUnchanged(record);
      if (ens.status === "fail") {
        this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, [ens.message]);
        throw new AccessLayerError("REVALIDATION_FAILED", FINAL_CHECK_FAILED, [ens.message]);
      }
    }
    record.approval = { digest: displayedDigest, approvedAt: this.#now(), account, chainId, confirmedFields: [...confirmedFields] };
    this.#ledger.transition(record, "approved");
    this.#ledger.emit("approval.granted", record);
    return this.#ledger.publish(record);
  }

  /**
   * Everything `approve` requires of one proposal before the wallet is asked anything: state,
   * expiry, still wanted, first-recipient wait, ticks, digest, token acknowledgement. Throws the
   * same errors `approve` does; used for each payment of a batch too.
   */
  assertApprovable(record: ProposalRecord, displayedDigest: string, confirmedFields: readonly IntentField[]): void {
    if (record.state !== "awaiting_user_approval") {
      throw new AccessLayerError("INVALID_STATE", `This is already ${STATE_WORDS[record.state]}, so it cannot be approved again. To do it again, ask the assistant for a new one.`);
    }
    this.#ledger.assertNotExpired(record);
    // Values that came from a document need the user's own tick. Missing ticks leave the proposal
    // approvable: the user can tick and press Proceed again.
    const unconfirmed = record.confirmations.filter((c) => !confirmedFields.includes(c.field));
    if (unconfirmed.length > 0) {
      throw new AccessLayerError(
        "CONFIRMATION_REQUIRED",
        "Some values did not come from you. Tick each highlighted value on the card to confirm it, then press Proceed.",
        unconfirmed.map((c) => c.prompt),
      );
    }
    if (displayedDigest !== record.digest || !this.#rules.transactionIntact(record)) {
      this.#ledger.fail(record, "invalidated", "APPROVAL_MISMATCH", CHANGED_SINCE_SHOWN);
      throw new AccessLayerError("APPROVAL_MISMATCH", CHANGED_SINCE_SHOWN);
    }
    // The proposal stays approvable: the user can acknowledge the token and press Proceed again.
    if (this.#rules.needsTokenAcknowledgement(record)) throw new AccessLayerError("ACKNOWLEDGEMENT_REQUIRED", ACKNOWLEDGEMENT_REQUIRED);
  }

  /**
   * Protected execution. Re-verifies integrity, approval, wallet context, policy and chain state,
   * then asks the wallet to open its own confirmation. Never callable from the agent port.
   */
  async execute(id: string): Promise<TransferReview> {
    if (this.#inFlight.has(id)) throw new AccessLayerError("DUPLICATE_EXECUTION", "This is already being sent. Wait for your wallet to finish.");
    this.#inFlight.add(id);
    try {
      return await this.#execute(id);
    } finally {
      this.#inFlight.delete(id);
    }
  }

  async #execute(id: string): Promise<TransferReview> {
    const record = this.#ledger.require(id);
    if (record.state !== "approved") {
      if (["wallet_requested", "submitted", "confirmed", "reverted"].includes(record.state)) {
        throw new AccessLayerError("DUPLICATE_EXECUTION", "This was already sent to your wallet. Check its card or your wallet's activity list instead of sending it again.");
      }
      throw new AccessLayerError("INVALID_STATE", `This is ${STATE_WORDS[record.state]}, not approved, so it cannot be sent. Approve it on its card first.`);
    }
    // A payment approved as part of a batch is sent only with the rest of that batch.
    if (record.batchId !== undefined) throw new AccessLayerError("INVALID_STATE", IN_A_BATCH);
    if (record.pairedSwapId !== undefined) throw new AccessLayerError("INVALID_STATE", APPROVAL_ONLY_WITH_SWAP);
    this.#ledger.assertNotExpired(record);

    // 1. Integrity: the stored transaction must still be exactly what the user approved.
    const tx = record.transaction;
    if (!record.approval || record.approval.digest !== record.digest || !this.#rules.transactionIntact(record)) {
      this.#ledger.fail(record, "invalidated", "APPROVAL_MISMATCH", CHANGED_SINCE_APPROVAL);
      throw new AccessLayerError("APPROVAL_MISMATCH", CHANGED_SINCE_APPROVAL);
    }
    // A token outside the trusted list is never sent without the user's recorded acknowledgement.
    if (this.#rules.needsTokenAcknowledgement(record)) {
      this.#ledger.fail(record, "invalidated", "ACKNOWLEDGEMENT_REQUIRED", TOKEN_NOT_CONFIRMED_AT_SEND);
      throw new AccessLayerError("ACKNOWLEDGEMENT_REQUIRED", TOKEN_NOT_CONFIRMED_AT_SEND);
    }

    // 2. Revalidate policy and live state immediately before the wallet request.
    const { state, checks } = await this.#sendChecks.finalChecks(record);
    const contextChanged = !state.account || !sameAddress(state.account, record.approval.account) || state.walletChainId !== record.approval.chainId;
    if (hasFailure(checks) || contextChanged) {
      // Cancel and withdrawal are refused while this is held (#inFlight), but a wallet or network
      // switch during the checks is not: keep the reason it recorded instead of writing this stale
      // copy over it.
      this.#ledger.assertStateUnchanged(record);
      const details = checks.filter((x) => x.status === "fail").map((x) => x.message);
      if (contextChanged) details.unshift(WALLET_CONTEXT_CHANGED);
      this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, details);
      throw new AccessLayerError("REVALIDATION_FAILED", FINAL_CHECK_FAILED, details);
    }

    // The checks above awaited the chain: a wallet or network switch (or MetaMask locking) during
    // that time must stop the send, not be overwritten by it.
    this.#ledger.assertStateUnchanged(record);

    // The spending budgets (#108), counted and recorded in one synchronous step: two payments sent at
    // the same time cannot both use the same room.
    const overBudget = this.#budget.reserve([{ id: record.id, spends: this.#budget.spendsOf(record) }]);
    if (overBudget !== null) {
      this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, [overBudget]);
      throw new AccessLayerError("REVALIDATION_FAILED", FINAL_CHECK_FAILED, [overBudget]);
    }

    // 3. Ask the wallet. The wallet shows its own confirmation; the user may still reject there.
    this.#ledger.transition(record, "wallet_requested");
    this.#ledger.emit("wallet.sign_requested", record);
    this.#ledger.publish(record);
    let hash: Hex;
    try {
      hash = await this.#wallet.sendTransaction(tx);
    } catch (err) {
      const info = toErrorInfo(err);
      if (info.code === "USER_REJECTED") {
        this.#ledger.fail(record, "rejected_by_user", "USER_REJECTED", "You rejected the transaction in your wallet, so nothing was sent. If that was a mistake, ask the assistant to propose it again.");
        this.#ledger.emit("approval.rejected", record, "wallet_user_rejected");
      } else {
        this.#ledger.fail(record, "failed", info.code, `Your wallet could not send this, so nothing was sent. ${info.message}`);
        this.#ledger.emit("transaction.failed", record, info.code);
      }
      return this.#reviews.toReview(record);
    }
    record.txHash = hash;
    this.#ledger.transition(record, "submitted", "Submitted; not final until a successful receipt is observed.");
    this.#ledger.emit("transaction.broadcast", record);

    // 4. Independently compare what the wallet broadcast with what the user approved.
    await this.#verifyBroadcast(record);
    return this.#ledger.publish(record);
  }

  async #verifyBroadcast(record: ProposalRecord): Promise<void> {
    if (!record.txHash) return;
    try {
      const observed = await this.#wallet.getTransaction(record.txHash);
      if (!observed) return; // not yet visible; receipt tracking continues
      const tx = record.transaction;
      const mismatches: string[] = [];
      if (!sameAddress(observed.from, tx.from)) mismatches.push("sender");
      if (!observed.to || !sameAddress(observed.to, tx.to)) mismatches.push("recipient");
      if (observed.value !== tx.value) mismatches.push("amount");
      if (observed.data.toLowerCase() !== tx.data.toLowerCase()) mismatches.push("data");
      if (observed.chainId !== null && observed.chainId !== tx.chainId) mismatches.push("chain");
      if (mismatches.length) {
        record.warnings.push(
          `Your wallet sent a transaction that differs from the one you approved (${mismatches.join(", ")}). Open your wallet's activity list now and check it; cancel it there if it is still waiting.`,
        );
        this.#ledger.emit("transaction.failed", record, "broadcast_mismatch");
      } else if (tx.gasLimit !== undefined && observed.gasLimit !== tx.gasLimit) {
        record.warnings.push("Your wallet used a different gas limit than ETHPS estimated. That is normal if you edited the fee in your wallet; otherwise check the transaction in your wallet's activity list.");
      }
    } catch {
      // Verification is best effort; receipt tracking still reports the final state.
    }
  }
}
