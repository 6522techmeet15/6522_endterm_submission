/**
 * Batches: several approved payments sent in one wallet confirmation (EIP-5792), and the assistant's
 * suggestion of a group. Split out of types.ts (#139).
 */
import type { Address, Hex } from "../../wallet/types.js";
import type { ErrorInfo } from "../../../shared/errors/errors.js";
import type { CheckResult } from "../../validation/checks.js";
import type { TransferReview } from "./review.js";
import type { FeasibilityView } from "../../batch/feasibility.js";

/**
 * A batch: several approved payments sent in one wallet confirmation as one all-or-nothing
 * transaction (EIP-5792). `dissolved`: it ended before anything was sent and its payments are back
 * on their own cards.
 */
export type BatchState =
  | "awaiting_user_approval"
  | "approved"
  | "wallet_requested"
  | "submitted"
  | "confirmed"
  | "reverted"
  | "rejected_by_user"
  | "failed"
  | "dissolved";

export interface BatchReview {
  readonly batchId: string;
  readonly createdBy: "user" | "assistant" | "app" | "turn";
  readonly state: BatchState;
  readonly memberIds: readonly string[];
  /** Each payment's own review, in the order they are sent. */
  readonly members: readonly TransferReview[];
  /** What leaves the account per asset ("ETH", a trusted token symbol, or an unlisted token's address). */
  readonly totals: readonly { readonly asset: string; readonly amount: string }[];
  /**
   * Estimate of the network fee for the whole batch at the network's current gas price. Not a
   * bound: MetaMask chooses the final fee (seen on Sepolia: it offered a much higher maximum).
   */
  readonly estimatedFeeWei?: string;
  readonly estimatedFeeEth?: string;
  /** MetaMask will first ask to upgrade the account to its smart account (EIP-7702). */
  readonly upgradeRequired: boolean;
  /** Checks over all payments together. Each payment's own checks are in its review. */
  readonly checks: readonly CheckResult[];
  /** True while the batch awaits approval, its checks pass and every payment could be approved. */
  readonly canProceed: boolean;
  readonly digest: string;
  readonly txHash?: Hex;
  readonly error?: ErrorInfo;
  readonly warnings: readonly string[];
  /**
   * The numbers the card runs `checkFeasibility` on as the user unticks payments (#410): each
   * payment's spends, the balances left after earlier approved groups of the request, and the fee.
   */
  readonly feasibility?: FeasibilityView;
  /** Set when this group is one page of a request of more than MAX_BATCH_CALLS payments. */
  readonly request?: BatchRequestView;
}

/**
 * A request of more payments than one MetaMask confirmation takes, shown and sent as consecutive
 * groups (pages). The next page is made only after the one before it is confirmed.
 */
export interface BatchRequestView {
  readonly requestId: string;
  /** This page's number (1-based) and how many pages the request takes as it stands. */
  readonly page: number;
  readonly pages: number;
  /** Payments of the request not on a page yet, in order; they have no card of their own meanwhile. */
  readonly queuedIds: readonly string[];
  /** Every payment the request started with. */
  readonly total: number;
  /** "open" while pages are still to come; "done" or "stopped" (failed, cancelled or expired) after. */
  readonly state: BatchRequestState;
}

export type BatchRequestState = "open" | "done" | "stopped";

export interface BatchRequestRecord {
  readonly id: string;
  readonly createdBy: BatchRecord["createdBy"];
  readonly total: number;
  queue: string[];
  readonly pageIds: string[];
  state: BatchRequestState;
}

/** The assistant's suggestion of a group. It never approves or sends; the user does that in the app. */
export type GroupOutcome =
  | {
      readonly status: "awaiting_user_approval";
      readonly groupId: string;
      readonly memberIds: readonly string[];
      readonly canProceed: boolean;
      readonly checks: readonly CheckResult[];
      readonly message: string;
    }
  | { readonly status: "invalid"; readonly error: ErrorInfo };


export interface BatchRecord {
  readonly id: string;
  /**
   * Who arranged it: the user, the assistant (a suggestion), the app for a swap and its approval
   * ("app"), or the page for the payments of one chat turn ("turn").
   */
  readonly createdBy: "user" | "assistant" | "app" | "turn";
  state: BatchState;
  /** Narrowed when the user approves only some of the payments (#410). */
  memberIds: readonly string[];
  readonly from: Address;
  readonly chainId: number;
  digest: string;
  readonly createdAt: number;
  support: "supported" | "ready";
  checks: CheckResult[];
  feeBoundWei: bigint | null;
  /** Balances per feasibility asset when the group was last checked, less earlier approved pages. */
  balances: Record<string, bigint | null>;
  readonly requestId?: string;
  callsId?: string;
  txHash?: Hex;
  error?: ErrorInfo;
  warnings: string[];
}
