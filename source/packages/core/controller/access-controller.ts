import type { Address, AtomicBatchSupport, TransactionWallet } from "../wallet/types.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import { feeAdvice, feeRatio, weiToEth } from "../fees/advice.js";
import { type UserSwapForm, type UserTransferForm } from "../intent/form.js";
import type { IntentField } from "../intent/layer.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import { budgetAsset, sameBudget, type Budget } from "../permissions/budgets.js";
import { ethAmountText } from "../validation/checks.js";
import type { BudgetUsage } from "./budget-guard.js";
import type { LimitOrderBudget } from "../limit/limit-controller.js";
import type { SpendingLimits } from "./types/reads.js";
import type { NodeHistoryQuery } from "../reads/node-history.js";
import type {
  TransferReview,
  BatchReview,
  GroupOutcome,
  ProposeOutcome,
  CheckOutcome,
  WalletInfo,
  ActivityEntry,
  ProposalPause,
  PendingDiagnosis,
  AgentAccessPort,
  AccessControllerOptions,
  NetworkFees,
} from "./types.js";
import { ACCOUNT_CHANGED, NETWORK_CHANGED } from "./messages.js";
import { createAutomationGuard } from "./automation-guard.js";
import type { AutomationGuard } from "../automations/types.js";
import { wireParts, type ControllerParts } from "./wiring.js";

// Everything access-controller.ts exported before the split (#102) is still exported from here.
export type {
  TokenReviewInfo,
  SwapSideInfo,
  SwapReviewInfo,
  ApprovalReviewInfo,
  RevokeReviewInfo,
  TransferReview,
  BatchState,
  BatchReview,
  GroupOutcome,
  ProposeOutcome,
  NeedsClarification,
  CheckOutcome,
  TransactionPreview,
  ConversionReviewInfo,
  WalletInfo,
  ActivityEntry,
  ProposalPause,
  TxStatus,
  PendingDiagnosis,
  AgentAccessPort,
  AccessControllerOptions,
  NetworkFees,
} from "./types.js";
export { stateChangedMessage, NOT_ADDRESS_OR_CONTACT } from "./messages.js";

/**
 * The access layer's one entry point. It hands each call to the part that does the work; wiring.ts
 * builds those parts (#102, #139).
 */
export class AccessController {
  readonly #wallet: TransactionWallet;
  /** Replaced (never mutated) when the user changes the assistant limit in the page; see setAgentSpendingLimit. */
  #policy: SpendingPolicy;
  readonly #automation: AccessControllerOptions["automation"];
  readonly #now: () => number;
  readonly #parts: ControllerParts;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: AccessControllerOptions) {
    this.#wallet = options.wallet;
    this.#policy = Object.freeze({ ...options.policy });
    this.#automation = options.automation;
    this.#now = options.now ?? Date.now;
    this.#parts = wireParts(options, { policy: () => this.#policy, now: this.#now });
    const ledger = this.#parts.ledger;
    this.#unsubscribe.push(
      this.#wallet.onAccountsChanged(() => ledger.invalidateActive(ACCOUNT_CHANGED)),
      this.#wallet.onChainChanged(() => ledger.invalidateActive(NETWORK_CHANGED)),
    );
  }

  dispose(): void {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#parts.ledger.clearListeners();
    this.#parts.pause.clearPauseListeners();
  }

  /** A narrow object for the agent tool registry. It has no approve, acknowledge or execute capability. */
  agentPort(): AgentAccessPort {
    return Object.freeze({
      getWalletInfo: () => this.getWalletInfo(),
      getBalances: (q: { address?: string; token?: string }) => this.#parts.reader.getBalances(q),
      getTokenAllowances: (q: { token?: string; owner?: string }) => this.#parts.reader.getTokenAllowances(q),
      checkAddress: (address: string) => this.#parts.reader.checkAddress(address),
      resolveEnsName: (name: string) => this.#parts.transferChecks.resolveEnsName(name),
      getRecentActivity: () => this.getRecentActivity(),
      getNodeHistory: (q: NodeHistoryQuery) => this.#parts.reader.getNodeHistory(q),
      noteOwnHistory: (result: Record<string, unknown>) => this.#parts.known.notePaid(result),
      getNetworkFees: () => this.getNetworkFees(),
      convertUsdToEth: (args: Record<string, unknown>) => this.#parts.transferChecks.convertUsdToEth(args),
      getTransactionStatus: (q: { proposalId?: string; txHash?: string }) => this.getTransactionStatus(q),
      checkTransfer: (args: unknown) => this.checkTransfer(args),
      proposeTransfer: (args: unknown) => this.proposeTransfer(args),
      checkSwap: (args: unknown) => this.checkSwap(args),
      proposeSwap: (args: unknown) => this.proposeSwap(args),
      proposeGroup: (args: unknown) => this.proposeGroup(args),
      proposeRevoke: (args: unknown) => this.proposeRevoke(args),
      proposeBatchPayment: (args: unknown) => this.#parts.proposals.proposeBatchPayment(args),
    });
  }

  /** The transfer checks, lent to the MetaMask automations. Trusted page wiring only; not on the agent port. */
  automationGuard(): AutomationGuard {
    return createAutomationGuard({
      transferChecks: this.#parts.transferChecks,
      pause: this.#parts.pause,
      rules: this.#parts.rules,
      automation: this.#automation,
      now: this.#now,
    });
  }

  /* ---------------------------------------------------------------- read-only */

  async getWalletInfo(): Promise<WalletInfo> {
    return { ...(await this.#parts.reads.getWalletInfo()), spendingLimits: this.spendingLimits() };
  }

  /** The user's limits as the assistant may read them (never change them): see WalletInfo.spendingLimits. */
  spendingLimits(): SpendingLimits {
    return { perTransactionEth: ethAmountText(this.#policy.maxNativeTransferWei), budgets: this.budgetUsage() };
  }

  /**
   * Network fee advice from the connected network's own fee history (the last 256 blocks): a level
   * (quiet, normal, busy, very busy) and what a plain ETH payment costs now and at the recent level.
   * Advice only: nothing here delays or changes a payment. `advice` is the raw numbers for the page.
   */
  async getNetworkFees(): Promise<NetworkFees> {
    const history = this.#wallet.getFeeHistory ? await this.#wallet.getFeeHistory(256).catch(() => null) : null;
    if (!history || history.baseFees.length < 2) {
      return { level: "unknown", note: "This network does not report its recent fees, so there is no advice. The wallet still shows the fee before you confirm." };
    }
    const advice = feeAdvice(history.baseFees, history.tips);
    return {
      level: advice.level,
      ratio: feeRatio(advice),
      blocks: advice.blocks,
      transferFeeNowEth: weiToEth(advice.transferFeeNowWei),
      transferFeeUsualEth: weiToEth(advice.transferFeeTypicalWei),
      note: "Advice only, from this network's last blocks. The user decides when to pay; never delay or schedule a payment on your own.",
      advice,
    };
  }

  /** See {@link Reads.getRecentActivity}. */
  getRecentActivity(): { scope: string; proposals: readonly ActivityEntry[] } {
    return this.#parts.reads.getRecentActivity();
  }

  async getBalance(address?: string): Promise<{ address: Address; balanceWei: string; balanceEth: string }> {
    return this.#parts.reads.getBalance(address);
  }

  async getTransactionStatus(query: { proposalId?: string; txHash?: string }): Promise<Record<string, unknown>> {
    return this.#parts.tracking.getTransactionStatus(query);
  }

  /* ---------------------------------------------------------------- proposals (agent-callable) */

  /** See {@link Proposals.checkTransfer}. */
  async checkTransfer(args: unknown): Promise<CheckOutcome> {
    return this.#parts.proposals.checkTransfer(args);
  }

  /** See {@link Proposals.primeTransferJudges}. */
  async primeTransferJudges(argsList: readonly unknown[]): Promise<() => void> {
    return this.#parts.proposals.primeTransferJudges(argsList);
  }

  /** See {@link Proposals.primeSwapJudges}. */
  async primeSwapJudges(argsList: readonly unknown[]): Promise<() => void> {
    return this.#parts.proposals.primeSwapJudges(argsList);
  }

  /** See {@link Proposals.proposeTransfer}. */
  async proposeTransfer(args: unknown): Promise<ProposeOutcome> {
    return this.#parts.proposals.proposeTransfer(args);
  }

  /* ---------------------------------------------------------------- the user's own form (trusted UI only) */

  /** See {@link Proposals.checkTransferFromUser}. */
  async checkTransferFromUser(form: UserTransferForm): Promise<CheckOutcome> {
    return this.#parts.proposals.checkTransferFromUser(form);
  }

  /** See {@link Proposals.proposeTransferFromUser}. */
  async proposeTransferFromUser(form: UserTransferForm): Promise<ProposeOutcome> {
    return this.#parts.proposals.proposeTransferFromUser(form);
  }

  /** See {@link Proposals.checkSwap}. */
  async checkSwap(args: unknown): Promise<CheckOutcome> {
    return this.#parts.proposals.checkSwap(args);
  }

  /** See {@link Proposals.proposeSwap}. */
  async proposeSwap(args: unknown): Promise<ProposeOutcome> {
    return this.#parts.proposals.proposeSwap(args);
  }

  /** See {@link Proposals.checkSwapFromUser}. */
  async checkSwapFromUser(form: UserSwapForm): Promise<CheckOutcome> {
    return this.#parts.proposals.checkSwapFromUser(form);
  }

  /** See {@link Proposals.proposeSwapFromUser}. */
  async proposeSwapFromUser(form: UserSwapForm): Promise<ProposeOutcome> {
    return this.#parts.proposals.proposeSwapFromUser(form);
  }

  /** See {@link RevokeProposals.proposeRevoke}. */
  async proposeRevoke(args: unknown): Promise<ProposeOutcome> {
    return this.#parts.revokes.proposeRevoke(args);
  }

  /* ---------------------------------------------------------------- trusted UI only */

  getReview(id: string): TransferReview {
    return this.#parts.reads.getReview(id);
  }

  /** The user's request a proposal stands for (its intent-layer claim); none when the checks refused it, which freed the request. */
  claimOf(id: string): string | undefined {
    const record = this.#parts.ledger.get(id);
    return record?.state === "rejected_by_checks" ? undefined : record?.claim;
  }

  listReviews(): TransferReview[] {
    return this.#parts.reads.listReviews();
  }

  subscribe(listener: (review: TransferReview) => void): () => void {
    return this.#parts.ledger.subscribe(listener);
  }

  /** See {@link RejectionPause.proposalPause}. */
  proposalPause(): ProposalPause {
    return this.#parts.pause.proposalPause();
  }

  /** See {@link RejectionPause.onProposalPauseChanged}. */
  onProposalPauseChanged(listener: (pause: ProposalPause) => void): () => void {
    return this.#parts.pause.onProposalPauseChanged(listener);
  }

  /** The most ETH (wei) one agent transfer or swap may move. Trusted UI only. */
  agentSpendingLimit(): bigint {
    return this.#policy.maxNativeTransferWei;
  }

  /**
   * The user sets the most ETH (wei) one agent transfer or swap may move. Trusted UI only: it is not
   * on the agent port, so a model cannot raise its own limit. New proposals use it, and so does the
   * re-check at approve and execute, so lowering it also stops waiting proposals above it.
   */
  setAgentSpendingLimit(wei: bigint): bigint {
    if (typeof wei !== "bigint" || wei <= 0n) {
      throw new AccessLayerError("INVALID_ARGUMENTS", "The assistant's spending limit must be more than zero. Set an amount above 0 ETH in Settings.");
    }
    if (wei === this.#policy.maxNativeTransferWei) return wei;
    const raised = wei > this.#policy.maxNativeTransferWei;
    this.#policy = Object.freeze({ ...this.#policy, maxNativeTransferWei: wei });
    this.#parts.ledger.emitSession("policy.limit_changed", raised ? "user_raised_limit" : "user_lowered_limit");
    return wei;
  }

  /** The daily and weekly spending budgets (#108) as set. Trusted UI only. */
  spendingBudgets(): readonly Budget[] {
    return this.#policy.budgets ?? [];
  }

  /**
   * The budgets as the limit-order controller applies them (#108): it checks, records and releases
   * its orders' spending in the same record as every other payment. Trusted UI wiring only.
   */
  limitOrderBudget(): LimitOrderBudget {
    const guard = this.#parts.budget;
    return {
      check: (spends) => guard.check(spends),
      reserve: (items) => guard.reserve(items),
      release: (id) => guard.release(id),
      keepFeeOnly: (id) => guard.keepFeeOnly(id),
    };
  }

  /** Each budget with what is used and left now, and when room frees up. */
  budgetUsage(): BudgetUsage[] {
    return this.#parts.budget.usage();
  }

  /**
   * The user sets the daily and weekly spending budgets (#108). Trusted UI only: not on the agent
   * port, so a model cannot change its own budget. One budget per asset and window; an empty list
   * removes them all. New proposals and every send from now on use them.
   */
  setSpendingBudgets(budgets: readonly Budget[]): readonly Budget[] {
    const clean: Budget[] = [];
    for (const b of budgets) {
      if (typeof b.amount !== "bigint" || b.amount <= 0n || (b.window !== "day" && b.window !== "week") || typeof b.asset !== "string") {
        throw new AccessLayerError("INVALID_ARGUMENTS", "A budget needs an amount above zero and a window of a day or a week. Check the budget in Settings.");
      }
      const asset = budgetAsset(b.asset);
      if (asset !== "ETH" && !/^0x[0-9a-f]{40}$/.test(asset)) throw new AccessLayerError("INVALID_ARGUMENTS", "A budget is for ETH or a token's address. Check the budget in Settings.");
      const budget = Object.freeze({ asset, window: b.window, amount: b.amount });
      const at = clean.findIndex((x) => sameBudget(x, budget));
      if (at >= 0) clean[at] = budget;
      else clean.push(budget);
    }
    const before = this.#policy.budgets ?? [];
    const loosened = before.some((old) => {
      const now = clean.find((x) => sameBudget(x, old));
      return !now || now.amount > old.amount;
    });
    this.#policy = Object.freeze({ ...this.#policy, budgets: Object.freeze(clean) });
    this.#parts.ledger.emitSession("policy.limit_changed", loosened ? "user_raised_budget" : "user_lowered_budget");
    return this.#policy.budgets!;
  }

  /** See {@link RejectionPause.resumeProposals}. */
  resumeProposals(): ProposalPause {
    return this.#parts.pause.resumeProposals();
  }

  cancel(id: string): TransferReview {
    return this.#parts.proposals.cancel(id);
  }

  /** See {@link Proposals.withdrawFromBlockedTurn}. */
  withdrawFromBlockedTurn(id: string): TransferReview {
    return this.#parts.proposals.withdrawFromBlockedTurn(id);
  }

  /** See {@link Proposals.withdrawFromStoppedTurn}. */
  withdrawFromStoppedTurn(id: string): TransferReview {
    return this.#parts.proposals.withdrawFromStoppedTurn(id);
  }

  /** See {@link Proposals.withdrawFromFailedTurn}. */
  withdrawFromFailedTurn(id: string): TransferReview {
    return this.#parts.proposals.withdrawFromFailedTurn(id);
  }

  /** See {@link Proposals.withdrawAtUserRequest}. */
  withdrawAtUserRequest(id: string): TransferReview {
    return this.#parts.proposals.withdrawAtUserRequest(id);
  }

  /** See {@link ProposalSending.acknowledgeUntrustedToken}. */
  acknowledgeUntrustedToken(id: string, displayedDigest: string): TransferReview {
    return this.#parts.sending.acknowledgeUntrustedToken(id, displayedDigest);
  }

  /** See {@link ProposalSending.approve}. */
  async approve(id: string, displayedDigest: string, confirmedFields: readonly IntentField[] = []): Promise<TransferReview> {
    return this.#parts.sending.approve(id, displayedDigest, confirmedFields);
  }

  /** See {@link ProposalSending.execute}. */
  async execute(id: string): Promise<TransferReview> {
    return this.#parts.sending.execute(id);
  }

  /** See {@link AutomaticPayments.executeAutomatic}. */
  async executeAutomatic(id: string): Promise<TransferReview> {
    return this.#parts.automaticPayments.executeAutomatic(id);
  }

  /** See {@link AutomaticPayments.executeAutomaticGroup}. */
  async executeAutomaticGroup(ids: readonly string[]): Promise<TransferReview[]> {
    return this.#parts.automaticPayments.executeAutomaticGroup(ids);
  }

  /** See {@link AutomaticPayments.payAutomaticOneByOne}. */
  async payAutomaticOneByOne(ids: readonly string[]): Promise<TransferReview[]> {
    return this.#parts.automaticPayments.payAutomaticOneByOne(ids);
  }

  /** See {@link AutomaticPayments.declineAutomaticOneByOne}. */
  declineAutomaticOneByOne(ids: readonly string[]): TransferReview[] {
    return this.#parts.automaticPayments.declineAutomaticOneByOne(ids);
  }

  /** See {@link ReceiptTracker.refreshStatus}. */
  async refreshStatus(id: string): Promise<TransferReview> {
    return this.#parts.tracking.refreshStatus(id);
  }

  /** See {@link ReceiptTracker.diagnosePending}. */
  async diagnosePending(id: string): Promise<PendingDiagnosis | null> {
    return this.#parts.tracking.diagnosePending(id);
  }

  /** See {@link ProposalLedger.expireDue}: the page calls it on a timer, so a card expires when its time is up, not when it is next touched. */
  expireDue(): string[] {
    return this.#parts.ledger.expireDue();
  }

  /** See {@link ReceiptTracker.recoverInterrupted}. */
  recoverInterrupted(): string[] {
    return this.#parts.tracking.recoverInterrupted();
  }

  /** See {@link ReceiptTracker.trackReceipt}. */
  async trackReceipt(id: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<TransferReview> {
    return this.#parts.tracking.trackReceipt(id, options);
  }

  /* ---------------------------------------------------------------- batches (EIP-5792), trusted UI only */

  /** See {@link BatchFlow.batchSupport}. */
  async batchSupport(): Promise<AtomicBatchSupport> {
    return this.#parts.batchFlow.batchSupport();
  }

  /**
   * Groups payments that are each waiting for approval into one batch for one wallet confirmation.
   * Only the user (trusted UI) makes a batch; the agent port has no batch method. Each payment keeps
   * every check it already passed; the batch adds checks over all of them together.
   */
  /** See {@link BatchFlow.createBatch}. */
  async createBatch(ids: readonly string[], options: { readonly by?: "user" | "turn" } = {}): Promise<BatchReview> {
    return this.#parts.batchFlow.createBatch(ids, options);
  }

  /** See {@link Proposals.proposeGroup}. */
  async proposeGroup(args: unknown): Promise<GroupOutcome> {
    return this.#parts.proposals.proposeGroup(args);
  }

  getBatch(batchId: string): BatchReview {
    return this.#parts.batchFlow.getBatch(batchId);
  }

  listBatches(): BatchReview[] {
    return this.#parts.batchFlow.listBatches();
  }

  /** See {@link BatchFlow.cancelBatch}. */
  cancelBatch(batchId: string): BatchReview {
    return this.#parts.batchFlow.cancelBatch(batchId);
  }

  /** See {@link BatchFlow.approveBatch}. */
  async approveBatch(
    batchId: string,
    displayedDigest: string,
    confirmedFields: Readonly<Record<string, readonly IntentField[]>> = {},
    selectedIds?: readonly string[],
  ): Promise<BatchReview> {
    return this.#parts.batchFlow.approveBatch(batchId, displayedDigest, confirmedFields, selectedIds);
  }

  /** See {@link BatchFlow.executeBatch}. */
  async executeBatch(batchId: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<BatchReview> {
    return this.#parts.batchFlow.executeBatch(batchId, options);
  }

  /** See {@link BatchFlow.refreshBatch}. */
  async refreshBatch(batchId: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<BatchReview> {
    return this.#parts.batchFlow.refreshBatch(batchId, options);
  }
}
