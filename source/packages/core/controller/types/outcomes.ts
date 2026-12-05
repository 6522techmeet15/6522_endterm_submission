/**
 * What check and propose calls return: a proposal for the user, a question back, or a preview.
 * JSON-safe. Split out of types.ts (#139).
 */
import type { Address, Hex } from "../../wallet/types.js";
import type { ErrorInfo } from "../../../shared/errors/errors.js";
import type { ClarificationReason } from "../../intent/layer.js";
import type { CheckResult } from "../../validation/checks.js";
import type { ApprovalReviewInfo, SwapReviewInfo, TokenReviewInfo, TransferReview } from "./review.js";

export type ProposeOutcome =
  | {
      readonly status: "awaiting_user_approval";
      readonly review: TransferReview;
      readonly message: string;
      readonly groupId?: string;
      /** The same request's card was already open, and this is that card: this call created nothing. */
      readonly alreadyOpen?: true;
    }
  | { readonly status: "auto_authorised"; readonly review: TransferReview; readonly message: string }
  | { readonly status: "rejected_by_checks"; readonly review: TransferReview; readonly message: string }
  | NeedsClarification
  | { readonly status: "invalid"; readonly error: ErrorInfo };

/** The access layer asks instead of proposing. `reasons` says why, for the UI, the audit trail and the test lab. */
export interface NeedsClarification {
  readonly status: "needs_clarification";
  readonly missing: readonly string[];
  readonly questions: readonly string[];
  readonly reasons: readonly ClarificationReason[];
}

export type CheckOutcome =
  | { readonly status: "passed" | "failed"; readonly checks: readonly CheckResult[]; readonly preview: TransactionPreview }
  | NeedsClarification
  | { readonly status: "invalid"; readonly error: ErrorInfo };

/** Non-signed preview. Contains no approval reference and cannot be executed. */
export interface TransactionPreview {
  readonly from: Address;
  readonly to: Address;
  readonly valueWei: string;
  readonly valueEth: string;
  readonly chainId: number;
  readonly data: Hex;
  readonly gasLimit?: string;
  readonly estimatedFeeWei?: string;
  /** Present for an ERC-20 transfer: `to` is then the token contract and `recipient` gets the tokens. */
  readonly token?: TokenReviewInfo;
  readonly recipient?: Address;
  /** Present for a Uniswap swap: `to` is then the router. */
  readonly swap?: SwapReviewInfo;
  /** Present when a token swap first needs an approval: `to` is then the token contract. */
  readonly approval?: ApprovalReviewInfo;
}
