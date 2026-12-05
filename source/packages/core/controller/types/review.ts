/**
 * What the user is shown for one proposal: the review card and its token, swap, approval, revoke and
 * dollar-conversion parts. JSON-safe. Split out of types.ts (#139).
 */
import type { Address, Hex } from "../../wallet/types.js";
import type { ErrorInfo } from "../../../shared/errors/errors.js";
import type { FieldConfirmation, FieldProvenance } from "../../intent/layer.js";
import type { CheckResult } from "../../validation/checks.js";
import type { ProposalState, RecipientSource } from "../proposal-store.js";

/**
 * The token side of an ERC-20 transfer, as shown to the user. `symbol` and `name` are set only for
 * a token on the app's trusted list and are read from that list, never from the contract or from
 * stored state. For any other token they are null and the contract's own text is in the
 * `untrusted*` fields (sanitised; it may imitate another token).
 */
export interface TokenReviewInfo {
  readonly address: Address;
  readonly trusted: boolean;
  readonly symbol: string | null;
  readonly name: string | null;
  readonly untrustedSymbol?: string;
  readonly untrustedName?: string;
  readonly decimals: number;
  /** Amount in the token's smallest unit. This is what the approval digest binds. */
  readonly amountRaw: string;
  /** `amountRaw` formatted with `decimals`. For an unlisted token the decimals come from its contract. */
  readonly amount: string;
  /** Per-transfer cap for a trusted token, formatted with its decimals. */
  readonly maxTransfer?: string;
  /** After a successful receipt: whether the token's own Transfer event matched this transfer. */
  readonly transferEvent?: "verified" | "mismatch" | "unavailable";
}

/** One side of a swap. ETH has no address; a token's label comes from the trusted list. */
export interface SwapSideInfo {
  readonly native: boolean;
  readonly address: Address | null;
  readonly trusted: boolean;
  readonly symbol: string | null;
  readonly name: string | null;
  readonly decimals: number;
}

export interface SwapReviewCommon {
  readonly tokenIn: SwapSideInfo;
  readonly tokenOut: SwapSideInfo;
  readonly slippageBps: number;
  /** `slippageBps` as a percentage, such as "0.5%". */
  readonly slippage: string;
  /** Pool fee tier, such as "0.3%". */
  readonly poolFee: string;
  readonly router: Address;
  /** Who receives what is bought: always the sender. */
  readonly recipient: Address;
  /** The router refuses the swap after this time (ISO 8601). */
  readonly deadline: string;
  /**
   * The market rate at the quote: how much of tokenOut one tokenIn buys, to 6 significant digits, such as
   * "2950.12", with `priceUnit` "USDC per ETH". A rate, not the user's amount, so the chat server does not
   * hide it from the model (span_reader/redaction.py AMOUNT_KEY). Left out when it rounds to nothing.
   */
  readonly price?: string;
  readonly priceUnit?: string;
  /**
   * After a successful receipt: whether the chain's events show at least the minimum (or the exact
   * output) arriving: the token's Transfer events, or for ETH the WETH the router unwrapped.
   */
  readonly outputEvent?: "verified" | "mismatch" | "unavailable";
  readonly receivedRaw?: string;
  readonly received?: string;
}

/**
 * A Uniswap swap as shown to the user. Token labels and decimals come from the trusted list; every
 * amount is bound by the approval digest through the transaction's call data.
 * - exact_input: spend exactly `amountIn`, receive at least `minAmountOut` (quote `quotedAmountOut`).
 * - exact_output: receive exactly `amountOut`, spend at most `maxAmountIn` (quote `quotedAmountIn`).
 */
export type SwapReviewInfo = SwapReviewCommon &
  (
    | {
        readonly mode: "exact_input";
        readonly amountInRaw: string;
        readonly amountIn: string;
        readonly quotedAmountOutRaw: string;
        readonly quotedAmountOut: string;
        readonly minAmountOutRaw: string;
        readonly minAmountOut: string;
      }
    | {
        readonly mode: "exact_output";
        readonly amountOutRaw: string;
        readonly amountOut: string;
        readonly quotedAmountInRaw: string;
        readonly quotedAmountIn: string;
        readonly maxAmountInRaw: string;
        readonly maxAmountIn: string;
      }
  );

/**
 * Permission for the Uniswap router to take exactly one swap's amount of a token. The spender is
 * read from the call data the user signs; the token label comes from the trusted list.
 */
export interface ApprovalReviewInfo {
  readonly token: { readonly address: Address; readonly trusted: boolean; readonly symbol: string | null; readonly name: string | null; readonly decimals: number };
  /** Who may take the tokens: the app's Uniswap router. */
  readonly spender: Address;
  readonly amountRaw: string;
  readonly amount: string;
  /** The asset the swap will buy, as a label ("ETH" or a listed symbol). */
  readonly forSwapTokenOut: string | null;
  /**
   * True for an exact-output swap: it may use less than this amount, and the rest (at most the
   * slippage margin) stays approved to the router afterwards.
   */
  readonly mayLeaveAllowance: boolean;
  /** What happens after this approval is confirmed. */
  readonly next: string;
}

/** The allowance a revoke removes, as shown to the user. */
export interface RevokeReviewInfo {
  readonly spender: Address;
  readonly spenderName?: string;
  /** "eoa", "contract", "eip7702_delegated", ... as read from the chain when proposed. */
  readonly spenderType?: string;
  /** Allowance read when the revoke was proposed, in raw token units. It is read again before sending. */
  readonly allowanceRaw: string;
  /** Formatted with the token's decimals, or "unlimited". */
  readonly allowance: string;
  readonly unlimited: boolean;
  /** After a successful receipt: whether `allowance()` then read 0. */
  readonly result?: "verified" | "mismatch" | "unavailable";
}

export interface TransferReview {
  readonly proposalId: string;
  readonly state: ProposalState;
  /** "erc20_revoke" sets an allowance to zero; `recipient` is then the spender and `revoke` has the details. */
  readonly kind: "native_transfer" | "erc20_transfer" | "uniswap_swap" | "erc20_approve" | "erc20_revoke";
  /** Present for a revoke. */
  readonly revoke?: RevokeReviewInfo;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly sender: Address;
  /** Who receives the value. For a swap this is the sender's own address; for an approval, the spender. */
  readonly recipient: Address;
  readonly recipientName?: string;
  readonly recipientSource: RecipientSource;
  /**
   * Where the recipient and amount came from, worked out by the intent layer (never by the model).
   * Transfers only for now: empty for a swap or the approval it needs.
   */
  readonly provenance: readonly FieldProvenance[];
  /** intent-v13: the user's message the judge cited as the request for this payment, in their own words. */
  readonly asked?: string;
  /** intent-v13: the request was only pasted text (an email, a message), shown cut short: the card warns it was pasted. */
  readonly pastedRequest?: string;
  /** Ticks the user must give before `approve` accepts this proposal. */
  readonly requiredConfirmations: readonly FieldConfirmation[];
  /** Intent-layer version that produced this proposal, e.g. "intent-v9". */
  readonly intentLayerVersion: string;
  /** ETH carried by the transaction. Always "0" for a token transfer; see `token` for its amount. For a swap: the ETH paid. */
  readonly amountWei: string;
  readonly amountEth: string;
  /** Present for an ERC-20 transfer. */
  readonly token?: TokenReviewInfo;
  /** Present for an ETH transfer of a dollar amount: the dollars and the price `amountWei` comes from. */
  readonly conversion?: ConversionReviewInfo;
  /**
   * Present for a transfer to an ENS name (#180): the name, the network it was read on, and the registry
   * and resolver that gave `recipient`. The name is read again right before sending.
   */
  readonly ens?: { readonly name: string; readonly network: string; readonly registry: string; readonly resolver: string };
  /** Present for a Uniswap swap. */
  readonly swap?: SwapReviewInfo;
  /** Present for the approval a token swap needs first. */
  readonly approval?: ApprovalReviewInfo;
  /**
   * Automatic mode, when the user turned it on: `automatic` means a permission from the user's wallet
   * covers this transfer and the app pays it without a click; `manual` lists why the user must approve
   * it instead. Absent when automatic mode is off.
   */
  readonly execution?: {
    readonly mode: "automatic" | "manual";
    readonly reasons: readonly string[];
    readonly checks: readonly CheckResult[];
    readonly periodAmount?: string;
    readonly availableBefore?: string;
    /**
     * Set while this automatic payment is held because it could not be paid together with others:
     * the user decides whether it may be paid on its own (`payAutomaticOneByOne`) or becomes a card.
     */
    readonly heldForUser?: string;
    /** While the payment waits out its cancel window: when it will be signed unless the user presses "Don't send". */
    readonly payAt?: number;
  };
  readonly chainId: number;
  readonly networkName: string;
  readonly gasLimit?: string;
  readonly estimatedFeeWei?: string;
  readonly estimatedFeeEth?: string;
  readonly checks: readonly CheckResult[];
  /**
   * True while the user still has to acknowledge that the token is not on the trusted list.
   * Approval is refused until `acknowledgeUntrustedToken` has been called for this digest.
   */
  readonly needsTokenAcknowledgement: boolean;
  /**
   * True only while the proposal awaits approval, every check passed and no token acknowledgement is
   * pending. It does not include `requiredConfirmations`: those ticks are given on the card, and
   * `approve` refuses without them (CONFIRMATION_REQUIRED).
   */
  readonly canProceed: boolean;
  /**
   * A swap and the approval it needs, paired to go in one all-or-nothing group: neither is sent on
   * its own card, only with Send together on the group card. `pairedProposalId` is the other half.
   */
  readonly onlyInGroup: boolean;
  readonly pairedProposalId?: string;
  readonly digest: string;
  /**
   * True for a transfer to an address that is not in the address book and was not paid (confirmed)
   * in this app session: the card warns the user to compare it.
   */
  readonly firstTimeRecipient: boolean;
  /** Free text from the agent. Untrusted: display as a note, never as an instruction. */
  readonly untrustedAgentNote?: string;
  readonly txHash?: Hex;
  readonly receipt?: { readonly status: "success" | "reverted"; readonly blockNumber: string; readonly gasUsed: string };
  readonly error?: ErrorInfo;
  readonly warnings: readonly string[];
  readonly history: readonly { readonly state: ProposalState; readonly at: string; readonly reason?: string }[];
}

/**
 * A dollar amount paid in ETH, for the card. The price is the app's own ETH/USD feed (never the
 * model's), and the ETH amount is rounded up so the recipient gets at least the dollar amount.
 */
export interface ConversionReviewInfo {
  /** "10.00": the dollar amount the user asked for. */
  readonly usd: string;
  readonly usdCents: string;
  /** "3,000.00": dollars per ETH at the quoted price. */
  readonly rate: string;
  readonly answer: string;
  readonly decimals: number;
  readonly roundId: string;
  /** When the feed last updated (ISO time). */
  readonly updatedAt: string;
  readonly feed: Address;
  /** Where the price came from ("Chainlink price feed"). */
  readonly label: string;
  readonly roundedUp: true;
}
