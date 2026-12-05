import type { JudgeManyPort, JudgePort, UsdInEth } from "./proposal-checks/transfer-checks.js";
/**
 * The access controller's types: what it returns (reviews, outcomes), what it takes (options) and the
 * shapes its parts share. Moved out of access-controller.ts unchanged (#102). The result types live in
 * types/ (review, batch, outcomes, reads) and are re-exported here, so the controller's parts import
 * every type from this file (#139).
 *
 * Internal, not public API: BatchRecord, Evaluation, EvaluateResult, PreparedAutomatic and
 * SwapReviewCommon are exported only for the controller's own parts. access-controller.ts and index.ts
 * do not re-export them; code outside packages/core/controller must not import them.
 */
export type * from "./types/review.js";
export type * from "./types/batch.js";
export type * from "./types/outcomes.js";
export type * from "./types/reads.js";

import type { SpendStore } from "../permissions/budgets.js";
import type { Address, TransactionWallet, UnsignedTransaction } from "../wallet/types.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import type { ErrorInfo } from "../../shared/errors/errors.js";
import type { AuditEvent } from "../audit/events.js";
import type { PriceFeedConfig } from "../../shared/config/price-feeds.js";
import type { EnsConfig } from "../../shared/config/ens.js";
import type { DIRECT_FORM_VERSION } from "../intent/form.js";
import type {
  ClarificationReason,
  FieldConfirmation,
  FieldProvenance,
  IntentLayer,
} from "../intent/layer.js";
import type { AddressBook } from "../permissions/address-book.js";
import type {
  AutomaticExecutor,
  AutomaticPayment,
  AutomationPolicy,
  ConversationGuard,
} from "../validation/automation.js";
import type { Grant } from "../permissions/grant.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import type { TokenRegistry } from "../permissions/token-registry.js";
import type {
  AddressCheck,
  AllowancesResult,
  BalancesResult,
} from "../reads/account-reader.js";
import type { CheckResult } from "../validation/checks.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";
import type {
  ProposalConversion,
  ProposalEns,
  ProposalIntent,
  ProposalRecord,
  ProposalStore,
  ProposalTokenSnapshot,
  RecipientSource,
} from "./proposal-store.js";
import type { ActivityEntry, NetworkFees, WalletInfo } from "./types/reads.js";
import type { NodeHistoryQuery } from "../reads/node-history.js";
import type { GroupOutcome } from "./types/batch.js";
import type { CheckOutcome, ProposeOutcome } from "./types/outcomes.js";

/**
 * The only operations an AI agent may reach. Everything here is read-only or produces a proposal
 * that still needs explicit user approval in the trusted UI.
 */
export interface AgentAccessPort {
  getWalletInfo(): Promise<WalletInfo>;
  getBalances(query: { address?: string; token?: string }): Promise<BalancesResult>;
  getTokenAllowances(query: { token?: string; owner?: string }): Promise<AllowancesResult>;
  checkAddress(address: string): Promise<AddressCheck>;
  /** The address an ENS name points to, read from the network's own ENS registry (#180). Throws when it has none. */
  resolveEnsName(name: string): Promise<{ readonly name: string; readonly address: Address; readonly network: string }>;
  getRecentActivity(): { scope: string; proposals: readonly ActivityEntry[] };
  /** The account's transfers read from the wallet's own node, for get_onchain_history when Etherscan is not set up (#280). Optional. */
  getNodeHistory?(query: NodeHistoryQuery): Promise<Record<string, unknown>>;
  /** The connected account's own history result, read by get_onchain_history: its paid addresses feed the address-poisoning check (AU-005). Optional. */
  noteOwnHistory?(result: Record<string, unknown>): void;
  /** Whether the network is busy now compared with its recent blocks. Advice only: it changes nothing. */
  getNetworkFees(): Promise<NetworkFees>;
  /** compute_usd_to_eth: a dollar amount in ETH at the app's own price feed. Throws when it cannot be converted. */
  convertUsdToEth(args: Record<string, unknown>): Promise<UsdInEth>;
  getTransactionStatus(query: { proposalId?: string; txHash?: string }): Promise<Record<string, unknown>>;
  checkTransfer(args: unknown): Promise<CheckOutcome>;
  proposeTransfer(args: unknown): Promise<ProposeOutcome>;
  checkSwap(args: unknown): Promise<CheckOutcome>;
  proposeSwap(args: unknown): Promise<ProposeOutcome>;
  /** Suggests sending waiting proposals together. The user still checks and sends the group. */
  proposeGroup(args: unknown): Promise<GroupOutcome>;
  /** Proposes `approve(spender, 0)`. There is no way to propose a non-zero approval. */
  proposeRevoke(args: unknown): Promise<ProposeOutcome>;
  /** Several transfers in one call, each fully checked, grouped for one confirmation. */
  proposeBatchPayment(args: unknown): Promise<(ProposeOutcome | GroupOutcome) & { readonly proposalIds?: readonly string[] }>;
}

/** An automatic payment that passed every check again and is ready for the session key. */
export interface PreparedAutomatic {
  readonly record: ProposalRecord;
  readonly grant: Grant;
  readonly payment: AutomaticPayment;
}

/* ------------------------------------------------------------------ controller */

export interface AccessControllerOptions {
  readonly wallet: TransactionWallet;
  /** The wallet the pre-payment checks read through (a two-node cross-check); defaults to `wallet`. Never signs. */
  readonly checkedReads?: TransactionWallet;
  readonly network: NetworkConfig;
  readonly policy: SpendingPolicy;
  readonly addressBook: AddressBook;
  /**
   * The user's own latest chat message, supplied by the trusted app (never the model). Enables the
   * check that a contact the user named is the one being paid. Omit to skip that check.
   */
  readonly currentUserRequest?: () => string;
  /**
   * The open chat's id, supplied by the trusted app. Each proposal keeps it, so a card warns about an identical
   * payment only from the same chat (a new chat is a new request). Omit: no repeat warnings about past payments.
   */
  readonly currentChat?: () => string | undefined;
  /**
   * intent-v13 (createIntentLayerV13): the judge that decides whether the user asked for a payment, a separate
   * model call through the chat server. Without it a v13 layer asks the user about every payment.
   */
  readonly judge?: JudgePort;
  /** intent-v13: the same judge for several payments of one step in one call (TransferChecks.primeJudges). */
  readonly judgeMany?: JudgeManyPort;
  /**
   * Decides whether proposed values are values the user chose. The page must feed the same instance
   * the user's messages and tool results (see apps/web/src/features/chat/lib/chat-loop.ts). Required: there is no default.
   */
  readonly intentLayer: IntentLayer;
  /** Trusted ERC-20 list for the configured network. Defaults to an empty list. */
  readonly tokens?: TokenRegistry;
  /** Trusted Uniswap deployment for the configured network. Without it, swaps are refused. */
  readonly uniswap?: UniswapConfig;
  /**
   * The ETH/USD price feed dollar amounts are converted with. Defaults to the app's own feed for the
   * configured network (`PRICE_FEEDS`); `null` turns dollar amounts off.
   */
  readonly priceFeed?: PriceFeedConfig | null;
  /**
   * The ENS registry ENS names are looked up in. Defaults to the app's own for the configured network
   * (`ENS_REGISTRIES`); `null` turns ENS names off.
   */
  readonly ens?: EnsConfig | null;
  readonly store?: ProposalStore;
  /** Where the spending the budgets count is kept (#108). Default: memory only. */
  readonly spendStore?: SpendStore;
  /**
   * Automatic (pre-authorised) payments. Without it every transfer needs the user's click. The policy
   * is read on every decision, so turning automatic payments off takes effect at once. The guard is
   * the current conversation's: the trusted page resets it only when the user starts a new chat.
   */
  readonly automation?: {
    readonly executor: AutomaticExecutor;
    readonly policy: () => AutomationPolicy;
    readonly guard: ConversationGuard;
    /** The wait before each automatic payment is signed, while its card offers "Don't send". Default AUTOMATIC_CANCEL_WINDOW_MS. */
    readonly cancelWindowMs?: number;
  };
  readonly now?: () => number;
  readonly proposalTtlMs?: number;
  /**
   * Proposals rejected by checks within `windowMs` that pause all new proposals from the agent until
   * the user calls `resumeProposals` (trusted UI). Repeated rejections (look-alike addresses, amounts
   * over the limit, ...) are a sign that the model is being steered. Default: 3 in 10 minutes.
   * `null` turns the limit off.
   */
  readonly rejectionLimit?: { readonly max: number; readonly windowMs: number } | null;
  readonly audit?: (event: AuditEvent) => void;
  readonly newId?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface Evaluation {
  readonly kind: "evaluated";
  readonly intent: ProposalIntent;
  readonly recipientSource: RecipientSource;
  readonly recipientName?: string;
  readonly provenance: readonly FieldProvenance[];
  readonly confirmations: readonly FieldConfirmation[];
  readonly claim?: string;
  /** intent-v13: the user's message the judge cited as the request (their own words). */
  readonly asked?: string;
  /** intent-v13: the pasted text that was the whole request, when the card opened from a paste (GroundOutcome). */
  readonly pastedRequest?: string;
  /** intent-v13: the tick for a scheduled or recurring payment's timing the user did not ask for (GroundOutcome). */
  readonly timingTick?: string;
  /** Set for a transfer the user entered in the Direct form (issue #22); recorded in place of the intent-layer version. */
  readonly origin?: typeof DIRECT_FORM_VERSION;
  readonly transaction: UnsignedTransaction;
  readonly token?: ProposalTokenSnapshot;
  readonly conversion?: ProposalConversion;
  readonly ens?: ProposalEns;
  readonly checks: CheckResult[];
  readonly estimatedFeeWei: bigint | null;
  readonly account: Address | null;
  readonly walletChainId: number | null;
  /** An approval evaluated together with the swap it is for, to be sent as one group. */
  readonly pairedSwap?: Evaluation;
  /** Revokes only: the allowance read now and the spender's account type, both for display. */
  readonly revoke?: { readonly allowanceRaw?: bigint; readonly spenderType?: string };
}

export type EvaluateResult =
  | Evaluation
  | { readonly kind: "clarification"; readonly missing: readonly string[]; readonly questions: readonly string[]; readonly reasons: readonly ClarificationReason[] }
  | { readonly kind: "invalid"; readonly error: ErrorInfo };
