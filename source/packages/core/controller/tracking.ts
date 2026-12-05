import { id as keccakId } from "ethers";
import type { Address, Hex, TransactionReceiptInfo, TransactionWallet } from "../wallet/types.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import { swapMinOut } from "../intent/swap.js";
import { addressTopic, ERC20_TRANSFER_TOPIC } from "../tokens/erc20.js";
import type { CheckResult } from "../validation/checks.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";
import type { ProposalRecord, ProposalState } from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import type { TransferReview, BatchReview, TxStatus, PendingDiagnosis } from "./types.js";
import {
  HASH_STATUS_UNAVAILABLE,
  OTHER_NETWORK,
  REVOKE_STILL_ALLOWED,
  REVOKE_UNVERIFIED,
  STATUS_DISPUTED,
  STATUS_UNAVAILABLE,
  SWAP_OUTPUT_MISMATCH,
  SWAP_OUTPUT_UNAVAILABLE,
  TOKEN_EVENT_MISMATCH,
  TOKEN_EVENT_UNAVAILABLE,
} from "./messages.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { sameAddress } from "../wallet/address.js";

export interface ReceiptTrackerOptions {
  /** The network's chain: a card restored from another one (the page switched networks) is history only. */
  readonly chainId: number;
  readonly chainReads: ChainReads;
  readonly inFlight: Set<string>;
  readonly ledger: ProposalLedger;
  readonly now: () => number;
  readonly reviews: ReviewBuilder;
  readonly sleep: (ms: number) => Promise<void>;
  readonly uniswap: UniswapConfig | undefined;
  readonly wallet: TransactionWallet;
  readonly refreshBatch: (id: string) => Promise<BatchReview>;
}

/**
 * What happens to a proposal after it is sent (#102): receipts and status, why a transfer has no
 * receipt yet, recovery after the page was reloaded mid-send, and checking that what was mined is what
 * was approved (token events, swap output, revokes). Also the sent-but-unmined transfers that balance
 * checks must count.
 */
export class ReceiptTracker {
  readonly #chainId: number;
  readonly #chainReads: ChainReads;
  readonly #inFlight: Set<string>;
  readonly #ledger: ProposalLedger;
  readonly #now: () => number;
  readonly #reviews: ReviewBuilder;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #uniswap: UniswapConfig | undefined;
  readonly #wallet: TransactionWallet;
  readonly #refreshBatch: (id: string) => Promise<BatchReview>;
  /** Receipt checks under way, by proposal id: a second caller waits for the first (#352). */
  readonly #refreshing = new Map<string, Promise<TransferReview>>();

  constructor(options: ReceiptTrackerOptions) {
    this.#chainId = options.chainId;
    this.#chainReads = options.chainReads;
    this.#inFlight = options.inFlight;
    this.#ledger = options.ledger;
    this.#now = options.now;
    this.#reviews = options.reviews;
    this.#sleep = options.sleep;
    this.#uniswap = options.uniswap;
    this.#wallet = options.wallet;
    this.#refreshBatch = options.refreshBatch;
  }

  async getTransactionStatus(query: { proposalId?: string; txHash?: string }): Promise<Record<string, unknown>> {
    if (query.proposalId !== undefined) {
      const review = await this.refreshStatus(query.proposalId);
      return {
        proposalId: review.proposalId,
        state: review.state,
        txHash: review.txHash ?? null,
        receipt: review.receipt ?? null,
        error: review.error ?? null,
        // The agent must be able to report what the user's review card shows, not just "confirmed".
        warnings: review.warnings,
        ...(review.token?.transferEvent !== undefined ? { tokenTransferEvent: review.token.transferEvent } : {}),
        ...(review.swap?.outputEvent !== undefined
          ? { swapOutputEvent: review.swap.outputEvent, ...(review.swap.received !== undefined ? { swapReceived: review.swap.received } : {}) }
          : {}),
      };
    }
    if (query.txHash === undefined || !/^0x[0-9a-fA-F]{64}$/.test(query.txHash)) {
      // error-message-ok: model-facing tool argument error
      throw new AccessLayerError("INVALID_ARGUMENTS", "Provide a proposalId or a 32-byte 0x transaction hash.");
    }
    const hash = query.txHash.toLowerCase() as Hex;
    let status: TxStatus;
    let receipt: Record<string, string> | null = null;
    try {
      const r = await this.#wallet.getTransactionReceipt(hash);
      if (r) {
        status = r.status === "success" ? "confirmed" : "reverted";
        receipt = { status: r.status, blockNumber: r.blockNumber.toString(), gasUsed: r.gasUsed.toString() };
      } else {
        status = (await this.#wallet.getTransaction(hash)) ? "pending" : "not_found";
      }
    } catch {
      status = "unavailable";
    }
    return { txHash: hash, status, receipt, ...(status === "unavailable" ? { error: HASH_STATUS_UNAVAILABLE } : {}) };
  }

  /**
   * One receipt check. Never treats a hash alone as success. A poll, the assistant's status check and
   * the balance checks can ask about the same transfer at once: they share one check, so a receipt is
   * recorded (and announced) once (#352).
   */
  refreshStatus(id: string): Promise<TransferReview> {
    const running = this.#refreshing.get(id);
    if (running) return running;
    const check = this.#refreshStatus(id).finally(() => this.#refreshing.delete(id));
    this.#refreshing.set(id, check);
    return check;
  }

  async #refreshStatus(id: string): Promise<TransferReview> {
    const record = this.#ledger.require(id);
    if (record.state !== "submitted" || !record.txHash) return this.#reviews.toReview(record);
    // Only the receipt read can mean "the network did not answer" (#345): the checks after a
    // successful receipt report their own failures, and the record is no longer "submitted" then.
    let receipt: TransactionReceiptInfo | null;
    try {
      receipt = await this.#wallet.getTransactionReceipt(record.txHash);
    } catch (error) {
      const settled = this.#settledMeanwhile(record);
      if (settled) return settled;
      // Two nodes disagree on the outcome: it stays sent, never failed, so an identical payment still warns (AU-006).
      const why = error instanceof AccessLayerError && error.code === "RPC_DISAGREE" ? STATUS_DISPUTED : STATUS_UNAVAILABLE;
      if (!record.warnings.includes(why)) record.warnings.push(why);
      return this.#ledger.publish(record);
    }
    // The record is a copy: whatever else settled it while the receipt was read stands.
    const settled = this.#settledMeanwhile(record);
    if (settled) return settled;
    if (!receipt) return this.#reviews.toReview(record);
    // The status is known now, so an earlier "did not answer, will check again" or "two nodes disagree" (one was
    // behind, or a reorg) no longer applies.
    record.warnings = record.warnings.filter((w) => w !== STATUS_UNAVAILABLE && w !== STATUS_DISPUTED);
    record.receipt = { status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
    if (receipt.status === "success") {
      this.#ledger.transition(record, "confirmed");
      this.#ledger.emit("transaction.confirmed", record);
      await this.verifyTokenTransfer(record);
      await this.#verifySwapOutput(record);
      await this.#verifyRevoke(record);
    } else {
      this.#ledger.transition(record, "reverted", "Included in a block but execution reverted.");
      this.#ledger.emit("transaction.failed", record, "reverted");
    }
    return this.#ledger.publish(record);
  }

  /** The stored record's review when it is no longer the state `record` was read in; otherwise null. */
  #settledMeanwhile(record: ProposalRecord): TransferReview | null {
    const stored = this.#ledger.get(record.id);
    if (stored && stored.state === record.state) return null;
    return this.#reviews.toReview(stored ?? record);
  }

  /**
   * Why a sent transfer has no receipt yet. The common stuck case is a wallet that numbered the
   * transaction ahead of the account (for example after a local test chain restarted): the network
   * holds it until the missing ones exist. Read-only; trusted UI only.
   */
  async diagnosePending(id: string): Promise<PendingDiagnosis | null> {
    const record = this.#ledger.require(id);
    if (record.state !== "submitted" || !record.txHash) return null;
    const tx = await this.#wallet.getTransaction(record.txHash).catch(() => null);
    if (!tx) return { kind: "unknown" };
    if (tx.blockNumber !== undefined && tx.blockNumber !== null) return { kind: "included" };
    if (tx.nonce === undefined || !this.#wallet.getTransactionCount) return { kind: "waiting" };
    const accountNonce = await this.#wallet.getTransactionCount(tx.from).catch(() => null);
    if (accountNonce !== null && tx.nonce > accountNonce) {
      return { kind: "nonce_gap", txNonce: tx.nonce.toString(), accountNonce: accountNonce.toString() };
    }
    return { kind: "waiting" };
  }

  /**
   * For a page that keeps proposals across reloads: a transfer that was approved or with the wallet
   * when the page closed has an unknown outcome. It is stopped and says so, never resumed.
   * Returns the ids it stopped. Trusted UI only.
   */
  recoverInterrupted(): string[] {
    const stopped: string[] = [];
    for (const record of this.#ledger.values()) {
      // Made on another network (the page switched since): never a card to approve here.
      if (record.state === "auto_authorised" && record.transaction.chainId !== this.#chainId) {
        this.#ledger.fail(record, "expired", "PROPOSAL_EXPIRED", OTHER_NETWORK);
        continue;
      }
      // Not yet paid when the page closed: the user decides now, with a normal card.
      if (record.state === "auto_authorised") {
        this.toManual(record, ["The page was reloaded before it was paid automatically."]);
        continue;
      }
      if (record.state === "session_signing") {
        this.#ledger.fail(
          record,
          "invalidated",
          "INTERRUPTED",
          "The page closed while the session key was paying this, so ETHPS does not know whether it was sent. Check the permissions page and your account activity before trying again.",
        );
        stopped.push(record.id);
        continue;
      }
      // A card still waiting from before the reload is history, not something to approve: whatever
      // is in storage (a stale tab, another page on this origin) must not become approvable, and
      // the chat that asked for it is not there to say whether it still stands.
      if (record.state === "awaiting_user_approval") {
        this.#ledger.fail(record, "expired", "PROPOSAL_EXPIRED", "This proposal is from before the page was reloaded. Ask the assistant again to get a new one.");
        continue;
      }
      if (record.state !== "approved" && record.state !== "wallet_requested") continue;
      this.#ledger.fail(
        record,
        "invalidated",
        "INTERRUPTED",
        "The page closed while this transfer was with your wallet, so ETHPS does not know whether it was sent. Check your wallet's activity list before trying again.",
      );
      stopped.push(record.id);
    }
    return stopped;
  }

  /** Polls for a receipt until a final state or timeout (state stays `submitted` on timeout). */
  async trackReceipt(id: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<TransferReview> {
    const interval = options.pollIntervalMs ?? 1000;
    const deadline = this.#now() + (options.timeoutMs ?? 120_000);
    for (;;) {
      const review = await this.refreshStatus(id);
      if (review.state !== "submitted" || this.#now() >= deadline) return review;
      await this.#sleep(interval);
    }
  }

  /**
   * After a successful receipt, look for the token's own `Transfer(sender, recipient, amount)`
   * event in that block. A token that moves a different amount (fee-on-transfer, rebasing) or
   * emits nothing gets a warning: the receipt alone does not prove the recipient got the amount.
   * Never throws, and does not save: every caller publishes the record right after (#345).
   */
  async verifyTokenTransfer(record: ProposalRecord): Promise<void> {
    const intent = record.intent;
    if (intent.kind !== "erc20_transfer" || !record.receipt || !record.txHash) return;
    const txHash = record.txHash.toLowerCase();
    try {
      const logs = await this.#wallet.getLogs({
        address: intent.token as Address,
        topics: [ERC20_TRANSFER_TOPIC, addressTopic(record.transaction.from), addressTopic(intent.recipient as Address)],
        fromBlock: record.receipt.blockNumber,
        toBlock: record.receipt.blockNumber,
      });
      const amount = BigInt(intent.amountRaw);
      const matched = logs.some(
        // Only an event emitted by this very transaction counts; a log without a hash proves nothing.
        (log) => log.transactionHash?.toLowerCase() === txHash && /^0x[0-9a-fA-F]{64}$/.test(log.data) && BigInt(log.data) === amount,
      );
      record.tokenTransferEvent = matched ? "verified" : "mismatch";
      if (!matched) record.warnings.push(TOKEN_EVENT_MISMATCH);
    } catch {
      record.tokenTransferEvent = "unavailable";
      record.warnings.push(TOKEN_EVENT_UNAVAILABLE);
    }
  }

  /**
   * After a successful receipt, add up what reached the user in this very transaction: the bought
   * token's `Transfer(…, sender, amount)` events, or for ETH the WETH9 `Withdrawal(router, amount)`
   * events (ETH transfers leave no log; the unwrap pays all it withdrew to the signed recipient).
   * Less than the approved minimum, or no event at all, is reported as a warning rather than
   * assumed fine: the receipt alone does not prove what arrived. Never throws; the caller publishes.
   */
  async #verifySwapOutput(record: ProposalRecord): Promise<void> {
    const intent = record.intent;
    if (intent.kind !== "uniswap_swap" || !record.receipt || !record.txHash) return;
    const txHash = record.txHash.toLowerCase();
    try {
      const filter =
        intent.tokenOut === "ETH"
          ? this.#uniswap
            ? { address: this.#uniswap.weth as Address, topics: [WETH_WITHDRAWAL_TOPIC, addressTopic(record.transaction.to)] }
            : null
          : { address: intent.tokenOut as Address, topics: [ERC20_TRANSFER_TOPIC, null, addressTopic(record.transaction.from)] };
      // error-message-ok: caught just below; the user sees SWAP_OUTPUT_UNAVAILABLE
      if (!filter) throw new Error("no WETH address configured");
      const logs = await this.#wallet.getLogs({ ...filter, fromBlock: record.receipt.blockNumber, toBlock: record.receipt.blockNumber });
      let received = 0n;
      for (const log of logs) {
        if (log.transactionHash?.toLowerCase() === txHash && /^0x[0-9a-fA-F]{64}$/.test(log.data)) received += BigInt(log.data);
      }
      const ok = received > 0n && received >= BigInt(swapMinOut(intent));
      record.swapOutput = { event: ok ? "verified" : "mismatch", receivedRaw: received.toString() };
      if (!ok) record.warnings.push(SWAP_OUTPUT_MISMATCH);
    } catch {
      record.swapOutput = { event: "unavailable" };
      record.warnings.push(SWAP_OUTPUT_UNAVAILABLE);
    }
  }

  /**
   * After a successful receipt, read the allowance again: a revoke worked only if it is now zero.
   * This does not rely on events, which some tokens do not emit. Never throws; the caller publishes.
   */
  async #verifyRevoke(record: ProposalRecord): Promise<void> {
    const intent = record.intent;
    if (intent.kind !== "erc20_revoke") return;
    const now = await this.#chainReads
      .readAllowance(intent.token as Address, record.transaction.from, intent.spender as Address)
      .catch(() => null);
    if (now === null) {
      record.revokeResult = "unavailable";
      record.warnings.push(REVOKE_UNVERIFIED);
    } else if (now === 0n) {
      record.revokeResult = "verified";
    } else {
      record.revokeResult = "mismatch";
      record.warnings.push(REVOKE_STILL_ALLOWED);
    }
  }

  /**
   * This session's transfers from `account` on `chainId` that went to the wallet but have no
   * receipt yet (other than `excludeId`). A node's balance does not include them until they are
   * mined, so the balance checks count them. Submitted ones get one receipt check first, so a
   * transfer that has been mined since stops being counted twice.
   */
  async unminedTransfers(account: Address, chainId: number, excludeId?: string): Promise<ProposalRecord[]> {
    const mine = (r: ProposalRecord) => r.id !== excludeId && sameAddress(r.transaction.from, account) && r.transaction.chainId === chainId;
    // One being sent right now is followed by its own sender; refreshing it here could race that.
    // It stays counted, which errs on the safe side. A group's payments share one transaction and
    // are refreshed through their group, so the group's own state follows.
    const batches = new Set<string>();
    for (const r of this.#ledger.values()) {
      if (r.state !== "submitted" || !mine(r) || this.#inFlight.has(r.id)) continue;
      if (r.batchId !== undefined) batches.add(r.batchId);
      else await this.refreshStatus(r.id);
    }
    for (const id of batches) await this.#refreshBatch(id).catch(() => undefined);
    return this.#ledger.values().filter((r) => UNMINED_STATES.includes(r.state) && mine(r));
  }

  /** An automatic proposal that may no longer be paid automatically becomes a normal review card. */
  toManual(record: ProposalRecord, reasons: readonly string[], checks?: readonly CheckResult[]): TransferReview {
    delete record.heldForUser; // a card is the user's own approval; nothing stays held
    record.automation = { mode: "manual", checks: checks ?? record.automation?.checks ?? [], reasons: [...reasons] };
    this.#ledger.transition(record, "awaiting_user_approval", `Needs your approval: ${reasons[0] ?? "automatic payment not possible"}`);
    this.#ledger.emit("automation.fallback", record, "automation_check_failed");
    this.#ledger.emit("approval.requested", record);
    return this.#ledger.publish(record);
  }
}

/**
 * Sent (or being sent) but with no receipt yet. A node's balance leaves these out until they are
 * mined, so the balance checks add them. `session_signing` is an automatic payment on its way.
 */
const UNMINED_STATES: readonly ProposalState[] = ["wallet_requested", "session_signing", "submitted"];

/** topic0 of WETH9 `Withdrawal(address indexed src, uint256 wad)`. */
const WETH_WITHDRAWAL_TOPIC = keccakId("Withdrawal(address,uint256)") as Hex;
