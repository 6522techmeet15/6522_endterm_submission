import type { BudgetUsage } from "../budget-guard.js";
/**
 * What the read-only calls return: wallet state, recent activity, the proposal pause, transaction
 * status and network fees. JSON-safe. Split out of types.ts (#139).
 */
import type { Address, Hex } from "../../wallet/types.js";
import type { FeeAdvice, FeeLevel } from "../../fees/advice.js";
import type { AccountType } from "../../reads/account-reader.js";
import type { ProposalState } from "../proposal-store.js";
import type { TransferReview } from "./review.js";

export interface WalletInfo {
  readonly connected: boolean;
  readonly address: Address | null;
  readonly chainId: number | null;
  readonly expectedChainId: number;
  readonly networkName: string;
  readonly onExpectedNetwork: boolean;
  /** What the connected account is on the expected network; null when not connected or on another network. */
  readonly accountType: AccountType | null;
  readonly delegatedTo?: Address;
  /**
   * True when the account's EIP-7702 delegation points at MetaMask's pinned smart-account contract
   * (what MetaMask's own "smart account" upgrade sets, needed for automatic payments). Any other
   * delegation still gets a warning.
   */
  readonly metamaskSmartAccount?: boolean;
  readonly warnings: readonly string[];
  /**
   * The limits the user set in Settings (#108), read-only: the most ETH in one transfer or swap, and
   * each daily or weekly budget with what is used and left. Only the user changes them, in Settings.
   */
  readonly spendingLimits?: SpendingLimits;
}

export interface SpendingLimits {
  readonly perTransactionEth: string;
  readonly budgets: readonly BudgetUsage[];
}

/** One proposal from this app session, for "what did I send?" questions. Not full chain history. */
export interface ActivityEntry {
  readonly proposalId: string;
  readonly kind: TransferReview["kind"];
  readonly state: ProposalState;
  readonly createdAt: string;
  readonly recipient: Address;
  readonly recipientName?: string;
  /** ETH transfers only. */
  readonly amountEth?: string;
  /** Token transfers only. `symbol` is null for a token that is not on the trusted list. */
  readonly token?: { readonly address: Address; readonly symbol: string | null; readonly trusted: boolean; readonly amount: string };
  /**
   * Swaps only. `amountIn` is the most that can be paid (exact for exact input, the maximum for exact
   * output); `minAmountOut` the least received (the minimum, or the exact output).
   */
  readonly swap?: {
    readonly mode: "exact_input" | "exact_output";
    readonly amountIn: string;
    readonly tokenIn: string | null;
    readonly tokenOut: string | null;
    readonly minAmountOut: string;
  };
  /** Approvals for a swap only: the token, the exact amount and the spender (the Uniswap router). */
  readonly approval?: { readonly token: string | null; readonly amount: string; readonly spender: Address };
  readonly txHash?: Hex;
}

/**
 * Whether the assistant may make new proposals. After `max` proposals rejected by checks within the
 * window, proposals are paused until the user resumes them in the trusted UI. Trusted UI only.
 */
export interface ProposalPause {
  readonly paused: boolean;
  /** When the pause started (ISO time); absent when not paused. */
  readonly since?: string;
  /** Proposals rejected by checks within the current window. */
  readonly rejectedInWindow: number;
  /** Rejections that pause proposals; null when the limit is off. */
  readonly max: number | null;
  readonly windowMs: number | null;
}

export type TxStatus = "pending" | "confirmed" | "reverted" | "not_found" | "unavailable";

/** Why a sent transaction has no receipt yet. Trusted UI only. */
export type PendingDiagnosis =
  /** Waiting in the network's queue like any other. */
  | { readonly kind: "waiting" }
  /** Already in a block; the receipt will follow. */
  | { readonly kind: "included" }
  /** The network does not know the transaction (dropped, or never reached it). */
  | { readonly kind: "unknown" }
  /** It uses a later transaction number than the account has reached, so the network holds it back. */
  | { readonly kind: "nonce_gap"; readonly txNonce: string; readonly accountNonce: string };

/** Network fee advice (getNetworkFees). Numbers are strings for people; `advice` keeps the exact values. */
export interface NetworkFees {
  readonly level: FeeLevel;
  /** Now compared with the recent median, one decimal ("3.2"). */
  readonly ratio?: string;
  readonly blocks?: number;
  /** A plain ETH payment's fee now and at the recent level, in ETH. */
  readonly transferFeeNowEth?: string;
  readonly transferFeeUsualEth?: string;
  readonly note: string;
  readonly advice?: FeeAdvice;
}
