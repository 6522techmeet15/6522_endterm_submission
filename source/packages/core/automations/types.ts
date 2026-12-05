/**
 * MetaMask automations: the features M1-M10 of the 2026-11-21 automation plan, as agent tools.
 *
 * The agent only proposes. Each proposal becomes one wallet request that waits on a card in the app;
 * the user presses the card's button and approves on MetaMask's own screen. Nothing here holds a key
 * of the user's or signs for them.
 *
 * Only methods MetaMask itself provides are sent to the wallet:
 *   - ERC-7715 Advanced Permissions: wallet_requestExecutionPermissions,
 *     wallet_getGrantedExecutionPermissions, wallet_getSupportedExecutionPermissions
 *   - EIP-5792 batches: wallet_sendCalls (atomicRequired: true), wallet_getCallsStatus,
 *     wallet_getCapabilities. MetaMask upgrades the account to its smart account (EIP-7702) itself
 *     when a batch needs it.
 *   - EIP-747: wallet_watchAsset
 *   - read-only eth_* calls.
 * Calls inside a batch go only to: ERC-20 tokens (approve, transfer), Uniswap's SwapRouter02 (the
 * trusted deployment in packages/shared/config/uniswap.ts), MetaMask's DelegationManager
 * (disableDelegation), plain ETH transfers, and the account itself (the upgrade batch).
 *
 * Every payment an automation makes possible goes through the same checks as a transfer
 * (`AutomationGuard`, built by the access controller): the intent layer, the spending policy, the
 * address book and look-alike checks, the rejection pause, the first-recipient wait and the ticks.
 */
import type { Address, BatchCall, Hex } from "../wallet/types.js";
import type { ErrorInfo } from "../../shared/errors/errors.js";
import type { FieldConfirmation, FieldProvenance } from "../intent/layer.js";
import type { CheckResult } from "../validation/checks.js";
import type { DecodedDelegation } from "../permissions/grant.js";
import type { ProposalConversion } from "../controller/proposal-store.js";

/** Which plan feature a wallet request implements (plan IDs in brackets). */
export type AutomationFeature =
  | "scheduled_payment" // M1: pay on a date
  | "recurring_payment" // M2 recurring payment / subscription, M4 pocket money
  | "agent_spend_limit" // M3: the app's own key may pay listed recipients up to X per period
  | "stream_payment" // M5: salary stream
  | "spending_budget" // M6 use-it-or-lose-it budget, M7 expiring token permission
  | "approve_swap_revoke" // M8: approve exactly, swap on Uniswap, approval back to 0
  | "batch_payment" // M9: pay several people in one confirmation
  | "panic_button" // M10: revoke every approval and permission, optionally sweep to a backup
  | "revoke_approvals" // part of M10 on its own
  | "revoke_permission" // one permission off (DelegationManager.disableDelegation)
  | "smart_account_upgrade" // EIP-7702 upgrade to MetaMask's smart account, through a batch
  | "watch_token"; // wallet_watchAsset: show a trusted token in MetaMask

/** ERC-7715 permission types MetaMask offers (as listed by @metamask/smart-accounts-kit 2.0.0). */
export type ExecutionPermissionType =
  | "native-token-periodic"
  | "erc20-token-periodic"
  | "native-token-stream"
  | "erc20-token-stream"
  | "native-token-allowance"
  | "erc20-token-allowance";

/** An asset the app resolved: "ETH" or an entry of the trusted token list. Never model text. */
export type AutomationAsset =
  | { readonly kind: "native"; readonly symbol: string; readonly decimals: 18 }
  | { readonly kind: "erc20"; readonly token: Address; readonly symbol: string; readonly decimals: number };

interface PermissionSpecBase {
  readonly chainId: number;
  /** The user's account (the delegator). Omitted: MetaMask uses the selected account. */
  readonly account?: Address;
  /** Who may use the permission: the app's own session key, or a key the user named. */
  readonly delegate: Address;
  readonly asset: AutomationAsset;
  /** Unix seconds. */
  readonly startTime: number;
  /** Unix seconds: the permission is dead after this. */
  readonly expiry: number;
  /** Allowed recipients (payee rule). Empty: any recipient. ERC-20 permissions allow at most one. */
  readonly payees: readonly Address[];
  /** Shown on MetaMask's screen. Written by code, never by the model. */
  readonly justification: string;
}

/** One ERC-7715 permission the app wants, before it becomes the wire request. Amounts in the smallest unit. */
export type PermissionSpec =
  | (PermissionSpecBase & { readonly kind: "periodic"; readonly periodAmount: bigint; readonly periodSeconds: number })
  | (PermissionSpecBase & {
      readonly kind: "stream";
      /** Released at once at startTime. */
      readonly initialAmount: bigint;
      /** Most that can ever be released. */
      readonly maxAmount: bigint;
      readonly amountPerSecond: bigint;
    })
  | (PermissionSpecBase & {
      readonly kind: "allowance";
      /** Total that may be spent before expiry (one-off, no refill). */
      readonly allowanceAmount: bigint;
    });

/** Exactly what the card's button sends to MetaMask. */
export type WalletRequest =
  | { readonly method: "wallet_requestExecutionPermissions"; readonly permission: PermissionSpec }
  | {
      readonly method: "wallet_sendCalls";
      /** Sent with atomicRequired: true from the connected account on the app's network. */
      readonly calls: readonly BatchCall[];
      /** One plain line per call, same order, for the card. */
      readonly callLabels: readonly string[];
    }
  | { readonly method: "wallet_watchAsset"; readonly token: { readonly address: Address; readonly symbol: string; readonly decimals: number } }
  /** No wallet screen: the app's own key signs a ticket inside the user's spend limit (tickets.ts). */
  | { readonly method: "app_key_ticket"; readonly ticket: TicketRequest };

/** A scheduled payment the app's own key signs inside the user's spend limit (the M3 grant). */
export interface TicketRequest {
  /** The spend limit's permission id (its delegation hash). */
  readonly budgetId: Hex;
  readonly payee: Address;
  readonly asset: AutomationAsset;
  /** In the smallest unit: the one payment, or the most per period of a recurring payment. */
  readonly amount: bigint;
  /** Recurring: how often it may pay (seconds). Absent: it pays once. */
  readonly periodSeconds?: number;
  /** Unix seconds. */
  readonly startTime: number;
  readonly expiry: number;
}

/** A ticket the app's key signed. Its terms are in the request and in result.permission. */
export interface IssuedTicket {
  readonly budgetId: Hex;
  /** The ticket's own delegation hash (also result.permission.permissionId). */
  readonly ticketId: Hex;
  /** Its claim link was copied: from then on only an on-chain cancel stops it. */
  readonly shared?: boolean;
  /** Deleted from this browser (never shared), or turned off on-chain by the app's key. Unix ms. */
  readonly cancelled?: { readonly how: "deleted" | "on_chain"; readonly at: number; readonly hash?: Hex };
}

export type WalletRequestState =
  /** Waiting on its card for the user to press "Open MetaMask". */
  | "waiting_for_user"
  /** With MetaMask (screen open, or batch sent and not final yet). */
  | "in_wallet"
  /** Permission granted, batch confirmed, or token added. */
  | "done"
  /** The user declined on MetaMask's screen. */
  | "rejected"
  /** MetaMask or the chain refused it, or the batch reverted. */
  | "failed"
  /** The user dismissed the card without opening MetaMask. */
  | "dismissed";

/** A permission MetaMask granted, as the app read it back from the signed delegation. */
export interface GrantedPermissionInfo {
  /** EIP-712 hash of the leaf delegation: the permission's id everywhere in the app. */
  readonly permissionId: Hex;
  readonly chainId: number;
  readonly account: Address | null;
  readonly delegate: Address;
  readonly delegationManager: Address;
  /** Opaque bytes for DelegationManager.redeemDelegations. */
  readonly context: Hex;
  /** Leaf first; the leaf is what disableDelegation takes. */
  readonly delegations: readonly DecodedDelegation[];
  readonly kind: "periodic" | "stream" | "allowance" | "unknown";
  readonly asset: AutomationAsset | { readonly kind: "unknown" };
  /** Per period (periodic), total cap (stream, allowance), in the smallest unit; null when unread. */
  readonly amount: bigint | null;
  readonly periodSeconds: number | null;
  readonly amountPerSecond: bigint | null;
  readonly startTime: number | null;
  readonly expiry: number | null;
  readonly payees: readonly Address[];
  /** Caveat enforcers the app could not read (an unpinned address or an unknown rule). */
  readonly unreadRules: readonly string[];
}

export interface WalletRequestResult {
  /** Permission requests: what MetaMask granted. */
  readonly permission?: GrantedPermissionInfo;
  /** M3 only: the grant passed packages/core/permissions/grant.ts verifyGrant and was saved for automatic payments. */
  readonly savedForAutomaticPayments?: boolean;
  /** Batches: MetaMask's batch id and, once known, the transaction hashes (wallet-reported, untrusted). */
  readonly batchId?: string;
  readonly transactionHashes?: readonly Hex[];
  /** Claim link for a permission whose delegate is a key the recipient made (fragment-only URL). */
  readonly claimLink?: string;
  /** app_key_ticket: the ticket the app's key signed (result.permission describes it as a one-off permission). */
  readonly ticket?: IssuedTicket;
  readonly error?: ErrorInfo;
}

/** One labelled row on a card. Values are code-written (amounts formatted, dates exact). */
export interface DetailRow {
  readonly label: string;
  readonly value: string;
}

export interface WalletRequestView {
  readonly requestId: string;
  readonly feature: AutomationFeature;
  readonly state: WalletRequestState;
  /** Short, e.g. "Pay riya 0.05 ETH on Tue 1 Dec 2026, 00:00". */
  readonly title: string;
  /** One plain sentence: what MetaMask will be asked to do. */
  readonly summary: string;
  /** One plain sentence: the most this can ever cost the user. */
  readonly worstCase: string;
  readonly details: readonly DetailRow[];
  readonly request: WalletRequest;
  /** The app's name for the wallet the card goes to, when it is not MetaMask (the card's button says "Open <name>"). */
  readonly walletName?: string;
  /** The model's `reason` argument, shown as untrusted agent text. */
  readonly untrustedAgentNote?: string;
  /** The transfer checks each payment passed (shown on the card). */
  readonly checks?: readonly CheckResult[];
  /** Ticks the user must give before Open MetaMask (values from a document or pasted text). */
  readonly confirmations?: readonly RequestConfirmation[];
  /** Unix ms. */
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Unix ms: after this the card can no longer be opened in MetaMask. */
  readonly expiresAt?: number;
  readonly result?: WalletRequestResult;
}

/** What every propose_* tool returns to the model. */
export type AutomationProposeOutcome =
  | {
      readonly status: "awaiting_user_in_wallet";
      readonly requestId: string;
      readonly title: string;
      readonly summary: string;
      readonly worstCase: string;
      /** Code-written next step for the model (the user must press the card's button, then approve in MetaMask). */
      readonly message: string;
    }
  | { readonly status: "nothing_to_do"; readonly message: string }
  | { readonly status: "needs_clarification"; readonly questions: readonly string[] }
  | { readonly status: "invalid"; readonly error: ErrorInfo };

export type AccountKind = "plain" | "metamask_smart_account" | "other_eip7702" | "contract";

export interface SmartAccountStatus {
  readonly account: Address;
  readonly chainId: number;
  /** The app's name for the connected wallet. */
  readonly wallet: string;
  /** Whether MetaMask's permissions and upgrade can be asked for: only with MetaMask in this browser. */
  readonly metaMaskFeatures: boolean;
  readonly accountKind: AccountKind;
  /** EIP-7702 delegate the account's code points to, if any. */
  readonly delegatedTo?: Address;
  /** EIP-5792 atomic capability: "ready" means MetaMask will offer the upgrade with the next batch. */
  readonly atomicBatch: "supported" | "ready" | "none";
  /** Permission types MetaMask offers on this chain (empty when it offers none or does not answer). */
  readonly permissionTypes: readonly string[];
  readonly notes: readonly string[];
}

/** "paid": a ticket already used its one payment. */
export type ScheduleStatus = "not_started" | "active" | "paid" | "expired" | "revoked" | "unknown";

/** One row of "My schedules": a permission MetaMask granted, merged with what the app knows about it. */
export interface ScheduleView {
  readonly permissionId: Hex;
  /** Set when this app requested it. */
  readonly feature?: AutomationFeature;
  readonly title: string;
  readonly status: ScheduleStatus;
  readonly delegate: Address;
  /** The delegate is this app's own session key: the app can pay it ("Pay now"). */
  readonly delegateIsAppKey: boolean;
  /** Code-written rows (amount, period, dates, recipients). */
  readonly details: readonly DetailRow[];
  /** Present when the delegate is a key the recipient made. */
  readonly claimLink?: string;
  readonly permission: GrantedPermissionInfo;
  readonly source: "app" | "metamask" | "both";
  /** A ticket inside the spend limit `budgetId`: Cancel instead of Revoke, and Pay now through the ticket. */
  readonly ticket?: { readonly budgetId: Hex; readonly shared: boolean };
}

export interface PermissionsListResult {
  readonly account: Address | null;
  readonly chainId: number;
  readonly schedules: readonly ScheduleView[];
  /** Permissions MetaMask listed that the app could not read. */
  readonly unreadable: number;
  readonly note: string;
}

/**
 * The model's side of the automations: read tools and propose_* tools. Every argument object is
 * untrusted JSON and is parsed strictly by the service. There is no confirm/send method here.
 */
/** A schedule as the model sees it: without MetaMask's raw permission (delegations, signatures, caveat terms). */
export type AgentScheduleView = Omit<ScheduleView, "permission">;

/** list_permissions' result: what the model needs to describe and revoke a schedule, and nothing the app alone uses. */
export interface AgentPermissionsListResult extends Omit<PermissionsListResult, "schedules"> {
  readonly schedules: readonly AgentScheduleView[];
}

export interface AutomationAgentPort {
  getSmartAccountStatus(): Promise<SmartAccountStatus>;
  listPermissions(): Promise<AgentPermissionsListResult>;
  getWalletRequestStatus(args: unknown): Promise<WalletRequestView>;
  proposeScheduledPayment(args: unknown): Promise<AutomationProposeOutcome>;
  proposeRecurringPayment(args: unknown): Promise<AutomationProposeOutcome>;
  proposeStreamPayment(args: unknown): Promise<AutomationProposeOutcome>;
  proposeSpendingBudget(args: unknown): Promise<AutomationProposeOutcome>;
  proposeAgentSpendLimit(args: unknown): Promise<AutomationProposeOutcome>;
  proposeRevokeApprovals(args: unknown): Promise<AutomationProposeOutcome>;
  proposeRevokePermission(args: unknown): Promise<AutomationProposeOutcome>;
  proposePanicButton(args: unknown): Promise<AutomationProposeOutcome>;
  proposeSmartAccountUpgrade(args: unknown): Promise<AutomationProposeOutcome>;
  proposeWatchToken(args: unknown): Promise<AutomationProposeOutcome>;
}

/** Agent tool name -> port method. The registry dispatches with this table. */
export const AUTOMATION_TOOL_METHODS = Object.freeze({
  get_smart_account_status: "getSmartAccountStatus",
  list_permissions: "listPermissions",
  get_wallet_request_status: "getWalletRequestStatus",
  propose_scheduled_payment: "proposeScheduledPayment",
  propose_recurring_payment: "proposeRecurringPayment",
  propose_stream_payment: "proposeStreamPayment",
  propose_spending_budget: "proposeSpendingBudget",
  propose_agent_spend_limit: "proposeAgentSpendLimit",
  propose_revoke_approvals: "proposeRevokeApprovals",
  propose_revoke_permission: "proposeRevokePermission",
  propose_panic_button: "proposePanicButton",
  propose_smart_account_upgrade: "proposeSmartAccountUpgrade",
  propose_watch_token: "proposeWatchToken",
} as const satisfies Record<string, keyof AutomationAgentPort>);

export type AutomationToolName = keyof typeof AUTOMATION_TOOL_METHODS;

/**
 * Claim ticket: everything Receive a payment (on the Wallet page) needs for anyone to pull a
 * payment to the payee from their own wallet. Public data only (the signed permission and its terms); never
 * a key. Travels in the fragment of the app's address (<app>/#t=...), so the browser sends it to no server.
 */
export interface ClaimTicket {
  readonly v: 1;
  readonly chainId: number;
  readonly delegationManager: Address;
  readonly context: Hex;
  readonly permissionId: Hex;
  /** Who may claim: ANY_DELEGATE for a link the app makes. */
  readonly delegate: Address;
  /** Where the money goes. */
  readonly payee: Address;
  readonly asset: AutomationAsset;
  readonly kind: "periodic" | "stream" | "allowance";
  /** Most one claim can take, in the smallest unit, as a decimal string (periodic: the period amount). */
  readonly amount: string;
  readonly startTime: number;
  readonly expiry: number;
  readonly title: string;
}

/** One payment inside an automation, as the model or the user's form gave it. */
export interface PaymentArgs {
  readonly recipient: string;
  /** Whole units, e.g. "0.05". Absent when the amount is `amountUsd`. */
  readonly amount?: string;
  /** Instead of `amount`: US dollars paid in ETH, converted at the app's own price (propose_transfer's amountUsd). */
  readonly amountUsd?: string;
  /** "ETH" (default) or a symbol on the trusted list. */
  readonly token?: string;
}

/** A tick on a MetaMask request: a value (recipient, amount), or a timing the user did not ask for (intent-v13). */
export interface RequestConfirmation {
  readonly field: FieldConfirmation["field"] | "timing";
  readonly prompt: string;
}

export interface PaymentCheckOptions {
  /** "agent": grounded by the intent layer. "user": the user's own form in the trusted page. */
  readonly from: "agent" | "user";
  readonly purpose: "check" | "propose";
  /** Paid later under a permission: today's balance and gas do not decide it. */
  readonly later: boolean;
  /** How and when the payment is made, for the intent layer's judge (intent-v13). Absent: one payment now. */
  readonly when?: string;
  /** A scheduled ("later") or recurring ("repeat") payment: intent-v13 ticks a timing the user's words did not ask for. */
  readonly timing?: "later" | "repeat";
}

export type GuardedPayment =
  | {
      readonly kind: "ok";
      readonly recipient: Address;
      readonly amount: bigint;
      /** null: ETH. */
      readonly token: Address | null;
      readonly checks: readonly CheckResult[];
      readonly provenance: readonly FieldProvenance[];
      readonly confirmations: readonly RequestConfirmation[];
      readonly claim?: string;
      /** A dollar amount: the price `amount` was converted at. */
      readonly conversion?: ProposalConversion;
    }
  | { readonly kind: "clarification"; readonly questions: readonly string[] }
  | { readonly kind: "refused"; readonly error: ErrorInfo };

/** The access controller's checks, lent to the automations. Read-only: it creates no proposal. */
export interface AutomationGuard {
  /** New agent proposals are paused after repeated rejections. */
  paused(): boolean;
  checkPayment(payment: PaymentArgs, options: PaymentCheckOptions): Promise<GuardedPayment>;
}
