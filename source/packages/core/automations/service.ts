/**
 * WalletAutomations: the MetaMask automations (plan features M1-M10) behind the agent's tools.
 *
 * The agent's side (`agentPort`) only reads and proposes. Each propose_* call parses the model's
 * untrusted arguments strictly, resolves names through the user's address book and tokens through
 * the trusted token list, and stores one wallet request that waits on a card in the app. Only the
 * page's own buttons reach `confirm`: the user's click opens MetaMask, and MetaMask's own screen is
 * the approval. Nothing here holds a key of the user's or signs for them.
 *
 * Every payment a request makes possible passes the transfer checks first (`AutomationGuard`), and
 * Open MetaMask applies a transfer's Proceed rules: expiry, still wanted, ticks, first-recipient wait
 * and a fresh check.
 */
import { decodeFunctionResult, encodeFunctionData, erc20Abi, formatUnits, getAddress } from "viem";
import { z } from "zod";
import { METAMASK_IDENTITY, type Address, type BatchCall, type CallsStatus, type Hex, type TransactionWallet, type WalletIdentity } from "../wallet/types.js";
import { sameAddress } from "../wallet/address.js";
import { decodeContext, getGrantedPermissions } from "../../adapters/wallets/metamask/advanced-permissions.js";
import { DELEGATION_MANAGER_ABI, LIMITED_CALLS_ABI } from "../../adapters/wallets/session/delegation-redeemer.js";
import type { DelegationFrameworkConfig } from "../../shared/config/delegation.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { AccessLayerError, fromProviderError, toErrorInfo, type AccessLayerErrorCode, type ErrorInfo, argumentIssue } from "../../shared/errors/errors.js";
import { checksumOrNull, type AddressBook } from "../permissions/address-book.js";
import { validateGrantRequest, verifyGrant, type DecodedCaveat, type DecodedDelegation, type Grant, type GrantRequest, type GrantResponse } from "../permissions/grant.js";
import type { TokenRegistry } from "../permissions/token-registry.js";
import type { AllowancesResult } from "../reads/account-reader.js";
import type { CheckResult } from "../validation/checks.js";
import type { ProposalConversion } from "../controller/proposal-store.js";
import { formatRate, formatUsdCents } from "../pricing/eth-usd.js";
import {
  disableDelegationCall,
  MAX_AUTOMATION_BATCH_CALLS,
  revokeApprovalCalls,
  TOO_MANY_CALLS_MESSAGE,
  sweepCalls,
  upgradeCalls,
} from "./batch-calls.js";
import { ANY_DELEGATE, claimUrl, ticketFromPermission } from "./claim-link.js";
import { DATE_MAX_LENGTH, EVERY_PATTERN, dayDiffersFromWords, everySeconds, everyText, formatDuration, formatExactDate, isUserDate, parseUserDate, startNow } from "./dates.js";
import { isOnceOnly, ticketCaveats, ticketFits, type PromisedTicket, type TicketMisfit, type TicketTerms } from "./tickets.js";
import {
  NATIVE_ASSET,
  permissionTypeOf,
  readGrantedPermission,
  requestExecutionPermission,
  supportedPermissionTypes,
  toGrantRequest,
  validatePermissionSpec,
} from "./permission-requests.js";
import type {
  AccountKind,
  AutomationAgentPort,
  AutomationGuard,
  PaymentArgs,
  AutomationAsset,
  AutomationFeature,
  AutomationProposeOutcome,
  DetailRow,
  ExecutionPermissionType,
  GrantedPermissionInfo,
  IssuedTicket,
  PermissionSpec,
  PermissionsListResult,
  ScheduleStatus,
  ScheduleView,
  SmartAccountStatus,
  WalletRequest,
  WalletRequestResult,
  WalletRequestState,
  WalletRequestView,
  RequestConfirmation,
  TicketRequest,
} from "./types.js";
import { UINT256_MAX } from "../tokens/erc20.js";

export interface AutomationStore {
  load(): string | null;
  save(json: string): void;
}

export interface WalletAutomationsOptions {
  /** The access controller's transfer checks (AccessController.automationGuard). */
  readonly guard: AutomationGuard;
  /** How long a card can be opened in MetaMask (ms). Default 10 minutes, like a proposal. */
  readonly ttlMs?: number | undefined;
  /** MetaMask's EIP-1193 provider: wallet_*ExecutionPermissions, wallet_watchAsset. */
  readonly provider: { request(args: { method: string; params?: unknown }): Promise<unknown> };
  /** The page's Eip1193Wallet: reads, getAtomicBatchSupport, sendCalls, getCallsStatus. */
  readonly wallet: TransactionWallet;
  readonly network: NetworkConfig;
  readonly framework: DelegationFrameworkConfig;
  readonly addressBook: Pick<AddressBook, "resolve">;
  readonly tokens: TokenRegistry;
  /** Live ERC-20 approvals of the connected account (the access layer's own read). */
  readonly allowances: () => Promise<AllowancesResult>;
  /** The app's session key address for this account and chain (load, or create on first use). */
  readonly appKey: (account: Address, chainId: number) => Promise<Address>;
  /** Persistence for wallet requests (bigint-safe JSON). Default: memory only. */
  readonly store?: AutomationStore | undefined;
  /** Signs the app key's "anyone may claim" step onto a granted permission (openClaimContext). None: no claim links. */
  readonly openClaim?: ((account: Address, chainId: number, context: Hex, delegationManager: Address) => Promise<Hex>) | undefined;
  /** The app's folder, where claim links open (`${claimBaseUrl}#t=...`), e.g. new URL("./", location.href).href. Default "./". */
  readonly claimBaseUrl?: string | undefined;
  /** Unix ms. */
  readonly now?: (() => number) | undefined;
  /** The user's newest typed request (the page's own copy): a scheduled payment's date is checked against its day words. */
  readonly currentUserRequest?: (() => string) | undefined;
  /** The wallet connected now (the app's own name for it). Default: MetaMask. */
  readonly walletIdentity?: (() => WalletIdentity) | undefined;
  /** After MetaMask granted an agent spend limit that passed verifyGrant: the page saves it for automatic payments. */
  readonly onAgentGrant?: ((saved: { grant: Grant; request: GrantRequest; notes: readonly string[] }) => void) | undefined;
  /**
   * The spend limits saved in this browser (M3 grants that passed verifyGrant) for this account and chain.
   * Scheduled ETH payments inside one become tickets the app's key signs, with no MetaMask screen. None: no tickets.
   */
  readonly budgets?: ((account: Address, chainId: number) => readonly Grant[]) | undefined;
  /** Signs a ticket with the app's key in front of a spend limit (delegation-redeemer ticketContext). None: no tickets. */
  readonly issueTicket?:
    | ((account: Address, chainId: number, budgetContext: Hex, caveats: readonly DecodedCaveat[], delegationManager: Address) => Promise<SignedTicket>)
    | undefined;
}

/** A ticket the app's key signed: the context with it in front, the new leaf, and its hash. */
export interface SignedTicket {
  readonly context: Hex;
  readonly delegation: DecodedDelegation;
  readonly hash: Hex;
}

/** What the model is told after every proposal: only the user can open MetaMask and approve. */
export const AWAITING_USER_MESSAGE =
  "Ready on a card in the app. The user must press Open MetaMask on that card and approve on MetaMask's own screen; you cannot do this for them. Tell the user what the card asks for.";

/** What the model is told after a ticket card: the user approves in the app, and MetaMask does not open. */
export const AWAITING_APPROVAL_MESSAGE =
  "Ready on a card in the app. The user must press Approve on that card; the app's own key then signs this payment inside the user's spend limit, and MetaMask does not open. You cannot approve it for them. Tell the user what the card asks for.";

/**
 * Text written for MetaMask, for the wallet actually connected: unchanged for MetaMask, else each
 * "MetaMask" becomes the app's name for that wallet (capitalised at a sentence start). Used only for
 * requests every wallet can do; MetaMask's own features never reach another wallet.
 */
export function forWallet(text: string, wallet: Pick<WalletIdentity, "name" | "metaMask">): string {
  if (wallet.metaMask) return text;
  // What only MetaMask is or does (its permissions, smart account, upgrade, "MetaMask in this browser") keeps its name.
  return text.replace(/(^|[.!?:]\s+|\()?(?<!through )MetaMask('s)?(?!'s smart| smart| permission|'s permission| Advanced| upgrade| in this browser| feature|'s own smart)/g, (_m, start: string | undefined, poss: string | undefined) => {
    const name = `${wallet.name}${poss ? "'s" : ""}`;
    return start === undefined || start === "(" ? `${start ?? ""}${name}` : `${start}${name[0]!.toUpperCase()}${name.slice(1)}`;
  });
}

/** What a wallet other than MetaMask is told for a MetaMask feature: nothing was prepared, and what works instead. */
export function metaMaskOnlyMessage(wallet: Pick<WalletIdentity, "name" | "kind">): string {
  const who = wallet.kind === "phone" ? "A phone wallet" : `${wallet.name[0]!.toUpperCase()}${wallet.name.slice(1)}`;
  return `${who} cannot do this: scheduled and recurring payments, streams, budgets, spend limits and the smart-account upgrade are MetaMask permissions, so they need MetaMask in this browser. Nothing was prepared. One-off transfers, swaps, limit orders and removing token approvals work with ${wallet.kind === "phone" ? "a phone wallet" : wallet.name}.`;
}

/** Requests only MetaMask in this browser can answer (ERC-7715 permissions and its smart-account upgrade). */
const METAMASK_ONLY = new Set<AutomationFeature>(["scheduled_payment", "recurring_payment", "stream_payment", "spending_budget", "agent_spend_limit", "smart_account_upgrade"]);
/** Requests sent as one wallet_sendCalls batch: another wallet must say it can send them all or none. */
const BATCHED = new Set<AutomationFeature>(["revoke_approvals", "revoke_permission", "panic_button"]);

/** What the model is told after a permission card on a plain account: the card itself offers the upgrade (#366). */
const WAITS_FOR_UPGRADE_MESSAGE =
  "Ready on a card in the app, already prepared: do not propose it again. The user's account is not a MetaMask smart account yet, so the card first asks the user to press its Upgrade to smart account button and approve in MetaMask, then press Open MetaMask and approve this. You cannot do either for them, and you must not propose propose_smart_account_upgrade for it. Tell the user what the card asks for.";

const NOT_CONNECTED_MESSAGE = "No wallet account is connected, so nothing was prepared. Connect a wallet in the app, then ask again.";
const NOT_FOUND_MESSAGE = "No MetaMask request with this id exists in this app. Ask the assistant to prepare the request again.";
const ALREADY_SENT_MESSAGE =
  "This card was already sent to MetaMask or closed, so it cannot be sent again. Ask the assistant for a new card if you still want this.";
const PERMISSION_NOT_FOUND_MESSAGE =
  "No permission with this id was found for the connected account, so nothing was prepared. Ask the assistant to list your permissions, then use an id from that list.";
const APP_KEY_UNAVAILABLE_MESSAGE =
  "The app could not load its own key in this browser, so nothing was prepared. Reload the page and try again; in a private window, use a normal window instead.";
const ONLY_LISTED_MESSAGE =
  "Only ETH and the tokens on the app's trusted list can be used for these MetaMask requests, so nothing was prepared. Pick one of those, then ask again.";
const PERMISSION_UNREADABLE_MESSAGE =
  "MetaMask answered, but the app could not read the answer. Open MetaMask's permissions page to see whether the permission was granted, and remove it there if you do not want it.";
const BATCH_UNREADABLE_MESSAGE =
  "MetaMask's answer could not be read, so the app does not know whether this was sent. Check MetaMask's activity tab before trying again.";
const WATCH_UNREADABLE_MESSAGE = "MetaMask's answer could not be read, so the token may not have been added. Check MetaMask's token list, then try again.";
const REVOKE_AFTER_4100_MESSAGE =
  "MetaMask closed this page's access right after its permission screen (a known MetaMask problem), so the app could not read the answer. In MetaMask, connect this site to your account again, then check Activity: the permission may already be granted.";
const INTERRUPTED_MESSAGE =
  "The page closed while MetaMask had this request, so the app does not know how it ended. Check MetaMask's permissions page or activity tab before asking again.";
const BATCH_REVERTED_MESSAGE =
  "MetaMask sent this, but it failed on the network, so nothing in it happened and the network fee was still paid. Ask the assistant to prepare it again.";
const BATCH_PARTLY_REVERTED_MESSAGE =
  "Part of this failed on the network and the network fee was paid. Check MetaMask's activity tab to see what went through before asking again.";
const BATCH_NOT_SENT_MESSAGE =
  "MetaMask did not send this, so nothing happened and no network fee was paid. Ask the assistant to prepare it again if you still want it.";
/** EIP-5792 errors, worded for these requests (the transfer cards' wording talks about their own cards). */
const BATCH_MESSAGES: Partial<Record<AccessLayerErrorCode, string>> = {
  BATCH_NOT_SUPPORTED:
    "MetaMask cannot send these calls together from this account on this network, so nothing was sent. Update MetaMask, then ask again; if it keeps happening, this network may not support MetaMask's smart account.",
  BATCH_UPGRADE_REJECTED:
    "MetaMask's smart account upgrade was declined or is turned off, so nothing was sent. Try again and accept the upgrade, or turn on smart accounts in MetaMask's settings.",
  BATCH_TOO_LARGE:
    "MetaMask refused this many calls in one go (its usual limit is 10), so nothing was sent. Ask the assistant for a smaller request, for example fewer approvals at a time.",
};
const NO_BATCHES_MESSAGE = "This wallet cannot send several calls together in one transaction, so nothing was sent. Use a wallet that can (MetaMask in this browser does), then ask again.";
/** For another wallet than MetaMask: its batch errors without MetaMask's smart-account advice. */
const OTHER_WALLET_BATCH_MESSAGES: Partial<Record<AccessLayerErrorCode, string>> = {
  BATCH_NOT_SUPPORTED: NO_BATCHES_MESSAGE,
  BATCH_UPGRADE_REJECTED: NO_BATCHES_MESSAGE,
  BATCH_TOO_LARGE: "The wallet refused this many calls in one go, so nothing was sent. Ask the assistant for a smaller request, for example fewer approvals at a time.",
};

const DAY = 86_400;
/** Payments to one recipient: the app makes an open claim link for them. */
const OPEN_CLAIM_FEATURES: ReadonlySet<AutomationFeature> = new Set(["scheduled_payment", "recurring_payment", "stream_payment"]);
const DEFAULT_TTL_MS = 10 * 60_000;
const EXPIRED_MESSAGE = "This card was not opened in time, so it expired and nothing was sent to MetaMask. Ask the assistant to prepare it again.";
const RECHECK_FAILED_MESSAGE = "This payment no longer passes the app's checks, so nothing was sent to MetaMask. Ask the assistant to prepare it again.";
const RELOADED_MESSAGE = "The page reloaded before this card was opened, so it was closed and nothing was sent. Ask the assistant to prepare it again.";
const PAUSED_MESSAGE = "New requests are paused after several were refused by the app's checks. Press Resume in the app to let the assistant propose again.";
const TICKET_NOT_SIGNED_MESSAGE =
  "The app's own key in this browser could not sign this payment, so nothing was signed. Reload the page and ask the assistant again; it will ask MetaMask instead if the key is missing.";
const TICKET_EXPIRED_MESSAGE = "This payment's time to pay ended before it was approved, so nothing was signed. Ask the assistant to schedule it again.";
const NOT_A_TICKET_MESSAGE = "This is not a scheduled payment inside your spend limit, so there is nothing to cancel here. Use Revoke for a permission MetaMask granted.";
const UNCHECKED_MESSAGE = "This lets money leave the wallet without naming who receives it, so its payments cannot be checked and nothing was prepared. Name the recipients, then ask again.";
/** Features that let money leave the account: each needs checked payments. */
const PAYING = new Set<AutomationFeature>(["scheduled_payment", "recurring_payment", "stream_payment", "spending_budget", "agent_spend_limit"]);
/** Gas kept back when a panic button moves ETH away: 1,000,000 gas at twice today's price. */
const SWEEP_GAS = 1_000_000n;
const MAX_STORED_REQUESTS = 200;
/** How long "My schedules" waits for MetaMask's list of permissions (a locked MetaMask may never answer). */
const LIST_TIMEOUT_MS = 10_000;
const AMOUNT = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const REQUEST_ID = /^wr_[0-9a-f]{16}$/;
/** How sentences name the app's own session key. */
const APP_KEY_TEXT = "this app's own key";

const TYPE_WORDS: Readonly<Record<ExecutionPermissionType, string>> = {
  "native-token-periodic": "permissions for repeated ETH payments",
  "erc20-token-periodic": "permissions for repeated token payments",
  "native-token-stream": "permissions that stream ETH",
  "erc20-token-stream": "permissions that stream a token",
  "native-token-allowance": "ETH budgets that end on a date",
  "erc20-token-allowance": "token budgets that end on a date",
};

/* ---------------------------------------------------------------- argument schemas (untrusted JSON) */

const amountArg = z.string().max(80).regex(AMOUNT);
/** US dollars paid in ETH: read and converted by the transfer checks (propose_transfer's amountUsd), which check its form. */
const usdArg = z.string().min(1).max(40);
const dateArg = z
  .string()
  .max(DATE_MAX_LENGTH)
  .refine(isUserDate, "a date as YYYY-MM-DD or YYYY-MM-DDTHH:MM (24-hour) in the user's local time, or today, tomorrow, the day after tomorrow, in N days or in N weeks, with an optional time such as 9am");
const partyArg = z.string().min(1).max(128);
const tokenArg = z.string().min(1).max(64);
/** "day", "week" or a whole number of days or weeks ("3 days", "2 weeks"): see dates.ts. */
const everyArg = z.string().max(16).regex(new RegExp(EVERY_PATTERN));
const reasonArg = z.string().max(240);

const scheduledArgs = z
  .object({
    recipient: partyArg,
    amount: amountArg.optional(),
    amountUsd: usdArg.optional(),
    date: dateArg,
    token: tokenArg.optional(),
    windowDays: z.number().int().min(1).max(30).optional(),
    reason: reasonArg.optional(),
  })
  .strict();
const recurringArgs = z
  .object({
    recipient: partyArg,
    amount: amountArg.optional(),
    amountUsd: usdArg.optional(),
    every: everyArg,
    endDate: dateArg,
    token: tokenArg.optional(),
    startDate: dateArg.optional(),
    reason: reasonArg.optional(),
  })
  .strict();
const streamArgs = z
  .object({
    recipient: partyArg,
    totalAmount: amountArg,
    endDate: dateArg,
    token: tokenArg.optional(),
    startDate: dateArg.optional(),
    initialAmount: amountArg.optional(),
    reason: reasonArg.optional(),
  })
  .strict();
const budgetArgs = z
  .object({
    amount: amountArg,
    endDate: dateArg,
    spender: partyArg.optional(),
    token: tokenArg.optional(),
    startDate: dateArg.optional(),
    recipients: z.array(partyArg).max(10).optional(),
    reason: reasonArg.optional(),
  })
  .strict();
const spendLimitArgs = z
  .object({
    amount: amountArg,
    every: everyArg,
    endDate: dateArg,
    recipients: z.array(partyArg).min(1).max(10),
    token: tokenArg.optional(),
    reason: reasonArg.optional(),
  })
  .strict();


const revokeApprovalsArgs = z
  .object({
    approvals: z
      .array(z.object({ token: tokenArg, spender: z.string().min(1).max(64) }).strict())
      .min(1)
      .max(100) // a bound on the input; over MAX_AUTOMATION_BATCH_CALLS is refused with its own message below
      .optional(),
    reason: reasonArg.optional(),
  })
  .strict();
const revokePermissionArgs = z.object({ permissionId: z.string().regex(/^0x[0-9a-fA-F]{64}$/), reason: reasonArg.optional() }).strict();
const panicArgs = z.object({ reason: reasonArg.optional() }).strict();
/** Moving the balances to a backup address is the user's own choice in the app, never the agent's. */
const userPanicArgs = z.object({ backupAddress: partyArg.optional() }).strict();
const upgradeArgs = z.object({ reason: reasonArg.optional() }).strict();
const watchArgs = z.object({ token: tokenArg }).strict();
const statusArgs = z.object({ requestId: z.string().min(1).max(64) }).strict();

/* ---------------------------------------------------------------- internal shapes */

/** A name the user must clarify. Becomes needs_clarification, never an error. */
class Clarify extends Error {
  constructor(readonly questions: readonly string[]) {
    super("The user must clarify a recipient.");
  }
}

/** Nothing to ask MetaMask for (already done, nothing live). Its message is for the user. */
class NothingToDo extends Error {}

interface Ctx {
  readonly account: Address;
  readonly chainId: number;
  readonly nowMs: number;
  readonly from: "agent" | "user";
  readonly wallet: WalletIdentity;
}

/** A payment that passed the transfer checks, kept to check again when the user opens MetaMask. */
interface CheckedPayment {
  readonly args: PaymentArgs;
  readonly from: "agent" | "user";
  readonly later: boolean;
  readonly recipient: Address;
  readonly amount: bigint;
  readonly claim?: string;
  readonly checks: readonly CheckResult[];
  readonly confirmations: readonly RequestConfirmation[];
  /** A dollar amount: the price `amount` was converted at, shown on the card. */
  readonly conversion?: ProposalConversion;
}

/** A recipient or key the app resolved: an address book contact (with its saved name) or a 0x address. */
interface Party {
  readonly address: Address;
  readonly name?: string;
}

interface Delegate {
  readonly address: Address;
  readonly isAppKey: boolean;
  /** Plain words for sentences: "this app's own key", "the key 0x...". */
  readonly text: string;
}

interface Support {
  readonly types: readonly string[];
  readonly ruleTypes: Readonly<Record<string, readonly string[]>>;
  readonly answered: boolean;
}

/** A request before it is stored. */
interface Draft {
  readonly feature: AutomationFeature;
  readonly title: string;
  readonly summary: string;
  readonly worstCase: string;
  readonly details: readonly DetailRow[];
  readonly request: WalletRequest;
  readonly delegateIsAppKey?: boolean;
  readonly swapDeadline?: number;
  /** A plain account, not MetaMask's smart account yet: the card offers the upgrade (WAITS_FOR_UPGRADE_MESSAGE). */
  readonly needsSmartAccount?: true;
  readonly payments?: readonly CheckedPayment[];
}

/** A stored request: the card's view plus what confirm checks again. */
interface RequestRecord {
  readonly view: WalletRequestView;
  /** The account and chain the request was built for. */
  readonly account: Address;
  readonly chainId: number;
  /** Permission requests: the delegate is this app's own key (no claim link then). */
  readonly delegateIsAppKey?: boolean;
  /** Approve-swap-revoke: the swap's time limit (unix seconds). */
  readonly swapDeadline?: number;
  readonly payments?: readonly CheckedPayment[];
  /** Unix ms. */
  readonly expiresAt?: number;
}

interface PermissionPlan {
  readonly feature: AutomationFeature;
  readonly payments?: readonly CheckedPayment[];
  readonly spec: PermissionSpec;
  readonly delegateIsAppKey: boolean;
  readonly title: string;
  readonly summary: string;
  readonly worstCase: string;
  readonly details: readonly DetailRow[];
  readonly support?: Support;
}

interface LiveApproval {
  readonly token: Address;
  /** The trusted list's label, or null for an unlisted token (shown by address). */
  readonly symbol: string | null;
  readonly spender: Address;
  readonly spenderName?: string;
}

/**
 * The MetaMask automations of one page. `agentPort()` is the model's side; every other public method
 * is for the trusted page only (the user's clicks), never reachable from a tool.
 */
export class WalletAutomations {
  readonly #guard: AutomationGuard;
  readonly #ttlMs: number;
  readonly #provider: WalletAutomationsOptions["provider"];
  readonly #wallet: TransactionWallet;
  readonly #network: NetworkConfig;
  readonly #framework: DelegationFrameworkConfig;
  readonly #addressBook: Pick<AddressBook, "resolve">;
  readonly #tokens: TokenRegistry;
  readonly #allowances: () => Promise<AllowancesResult>;
  readonly #appKey: (account: Address, chainId: number) => Promise<Address>;
  readonly #store: AutomationStore | undefined;
  readonly #claimBaseUrl: string;
  readonly #openClaim: WalletAutomationsOptions["openClaim"];
  readonly #now: () => number;
  readonly #currentUserRequest: (() => string) | undefined;
  readonly #onAgentGrant: WalletAutomationsOptions["onAgentGrant"];
  readonly #budgets: WalletAutomationsOptions["budgets"];
  readonly #issueTicket: WalletAutomationsOptions["issueTicket"];
  readonly #identity: () => WalletIdentity;
  readonly #records = new Map<string, RequestRecord>();
  readonly #listeners = new Set<() => void>();
  /** Requests whose confirm is running: a second click must not open MetaMask twice. */
  readonly #busy = new Set<string>();

  constructor(opts: WalletAutomationsOptions) {
    this.#guard = opts.guard;
    this.#ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.#provider = opts.provider;
    this.#wallet = opts.wallet;
    this.#network = opts.network;
    this.#framework = opts.framework;
    this.#addressBook = opts.addressBook;
    this.#tokens = opts.tokens;
    this.#allowances = opts.allowances;
    this.#appKey = opts.appKey;
    this.#store = opts.store;
    this.#claimBaseUrl = opts.claimBaseUrl ?? "./";
    this.#openClaim = opts.openClaim;
    this.#now = opts.now ?? (() => Date.now());
    this.#currentUserRequest = opts.currentUserRequest;
    this.#onAgentGrant = opts.onAgentGrant;
    this.#budgets = opts.budgets;
    this.#issueTicket = opts.issueTicket;
    this.#identity = opts.walletIdentity ?? (() => METAMASK_IDENTITY);
    this.#load();
  }

  /** Frozen object with only the AutomationAgentPort methods: reads and proposals, no confirm. */
  agentPort(): AutomationAgentPort {
    const p = <T>(schema: z.ZodType<T>, build: (a: T, ctx: Ctx) => Promise<Draft>, feature?: AutomationFeature) => (args: unknown) =>
      this.#propose(schema, args, build, "agent", feature);
    return Object.freeze({
      getSmartAccountStatus: async () => this.#smartAccountStatus(await this.#walletContext("agent")),
      // The raw permission stays with the app: the model gets nothing from it, and its 64-hex values (a root
      // delegation's authority is 0xfff...f) read as private keys to the secret check, blocking the turn (#460).
      listPermissions: async () => {
        const list = await this.schedules();
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the permission is dropped on purpose
        return { ...list, schedules: list.schedules.map(({ permission: _raw, ...view }) => view) };
      },
      // The same for a request's status (#524): the card keeps the permission, the model gets the rest.
      getWalletRequestStatus: async (args: unknown) => {
        const view = await this.#requestStatus(args);
        if (!view.result?.permission) return view;
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the permission is dropped on purpose
        const { permission: _raw, ...result } = view.result;
        return { ...view, result };
      },
      proposeScheduledPayment: p(scheduledArgs, (a, ctx) => this.#scheduled(a, ctx), "scheduled_payment"),
      proposeRecurringPayment: p(recurringArgs, (a, ctx) => this.#recurring(a, ctx), "recurring_payment"),
      proposeStreamPayment: p(streamArgs, (a, ctx) => this.#stream(a, ctx), "stream_payment"),
      proposeSpendingBudget: p(budgetArgs, (a, ctx) => this.#budget(a, ctx), "spending_budget"),
      proposeAgentSpendLimit: p(spendLimitArgs, (a, ctx) => this.#spendLimit(a, ctx), "agent_spend_limit"),
      proposeRevokeApprovals: p(revokeApprovalsArgs, (a, ctx) => this.#revokeApprovals(a, ctx)),
      proposeRevokePermission: p(revokePermissionArgs, (a, ctx) => this.#revokePermission(a.permissionId, ctx)),
      proposePanicButton: p(panicArgs, (_a, ctx) => this.#panic(undefined, ctx)),
      proposeSmartAccountUpgrade: p(upgradeArgs, (_a, ctx) => this.#upgrade(ctx), "smart_account_upgrade"),
      proposeWatchToken: p(watchArgs, async (a) => this.#watchToken(a)),
    });
  }

  /** The Wallet page's forms (trusted page only): the user's own values, checked like its Send form. */
  userPort() {
    const p = <T>(schema: z.ZodType<T>, build: (a: T, ctx: Ctx) => Promise<Draft>, feature?: AutomationFeature) => (args: unknown) =>
      this.#propose(schema, args, build, "user", feature);
    return Object.freeze({
      smartAccountStatus: async () => this.#smartAccountStatus(await this.#walletContext("user")),
      proposeScheduledPayment: p(scheduledArgs, (a, ctx) => this.#scheduled(a, ctx), "scheduled_payment"),
      proposeRecurringPayment: p(recurringArgs, (a, ctx) => this.#recurring(a, ctx), "recurring_payment"),
      proposePanicButton: p(userPanicArgs, (a, ctx) => this.#panic(a.backupAddress, ctx)),
    });
  }

  /* ---------------------------------------------------------------- trusted page only */

  /** Every wallet request, newest first (made in the same millisecond: the later one first). */
  requests(): readonly WalletRequestView[] {
    return [...this.#records.values()]
      .reverse()
      .map((r) => r.view)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  get(requestId: string): WalletRequestView {
    return this.#record(requestId).view;
  }

  /** The chain a request was built for (its card names the network). */
  chainIdOf(requestId: string): number {
    return this.#record(requestId).chainId;
  }

  /** The user's requests the payments of a wallet request stand for (their intent-layer claims). */
  claimsOf(requestId: string): string[] {
    return (this.#records.get(requestId)?.payments ?? []).flatMap((p) => (p.claim !== undefined ? [p.claim] : []));
  }

  /**
   * The user pressed Open MetaMask: sends the request to MetaMask, whose own screen asks the user.
   * Throws (and leaves the card waiting) when MetaMask is not on the account and network the card
   * was made for; the user can fix that and press again.
   */
  async confirm(requestId: string, confirmedFields: readonly string[] = []): Promise<WalletRequestView> {
    const rec = this.#record(requestId);
    if (rec.view.state !== "waiting_for_user" || this.#busy.has(requestId)) throw new AccessLayerError("INVALID_STATE", ALREADY_SENT_MESSAGE);
    return this.#send(requestId, confirmedFields);
  }

  /** Sends a request to the wallet, after checking again that the wallet and account can take it. */
  async #send(requestId: string, confirmedFields: readonly string[]): Promise<WalletRequestView> {
    const rec = this.#record(requestId);
    this.#busy.add(requestId);
    try {
      const ctx = await this.#walletContext("user");
      if (!sameAddress(ctx.account, rec.account)) {
        throw new AccessLayerError(
          "WALLET_NOT_CONNECTED",
          forWallet(
            `MetaMask has another account selected than the one this card was made for (${rec.account}), so nothing was sent. Switch to that account in MetaMask, then press Open MetaMask again.`,
            ctx.wallet,
          ),
        );
      }
      await this.#assertConfirmable(requestId, confirmedFields);
      // The wallet may have changed since the card was made: a MetaMask request never goes to another one.
      await this.#assertWalletCan(rec.view.feature, ctx);
      const request = rec.view.request;
      switch (request.method) {
        case "wallet_requestExecutionPermissions":
          await this.#assertSmartAccount(ctx.account);
          return await this.#sendPermission(requestId, ctx, request.permission);
        case "wallet_sendCalls":
          return await this.#sendBatch(requestId, ctx, request.calls);
        case "wallet_watchAsset":
          return await this.#sendWatch(requestId, request.token);
        case "app_key_ticket":
          return await this.#sendTicket(requestId, ctx, request.ticket);
      }
    } finally {
      this.#busy.delete(requestId);
    }
  }

  /**
   * A permission goes to MetaMask only once the account is MetaMask's smart account. Sent from a plain
   * account, MetaMask tries the upgrade inside the permission request and often fails halfway (or refuses);
   * the upgrade has its own card. Throws with the card left waiting, so it can be pressed again after the
   * upgrade went through. When the account's code cannot be read, MetaMask's own screen decides.
   */
  async #assertSmartAccount(account: Address): Promise<void> {
    const code = await this.#wallet.getCode(account).catch(() => null);
    if (code === null) return;
    const kind = classifyAccount(code, this.#framework).kind;
    if (kind === "metamask_smart_account") return;
    throw new AccessLayerError(
      "REVALIDATION_FAILED",
      kind === "plain"
        ? "Your account is not a MetaMask smart account yet, so nothing was sent. Approve the smart-account upgrade first (the Upgrade to smart account button on this card, or your account at the top right), wait until it has gone through, then press this button again."
        : "Your account already uses another smart-account contract, so MetaMask cannot grant this permission and nothing was sent. In MetaMask's account settings, switch the account back to a standard account or to MetaMask's smart account, then press this button again.",
    );
  }

  /** The user closed the card without opening MetaMask. */
  dismiss(requestId: string): WalletRequestView {
    const rec = this.#record(requestId);
    if (rec.view.state !== "waiting_for_user" || this.#busy.has(requestId)) {
      throw new AccessLayerError(
        "INVALID_STATE",
        "Only a card that is still waiting can be dismissed, and this one was already sent to MetaMask or closed. Check its result on the card instead.",
      );
    }
    return this.#finish(requestId, "dismissed");
  }

  /** Cards still waiting past their time are closed now, as after a reload (the page calls this on a timer). */
  expireDue(): void {
    const now = this.#now();
    for (const rec of [...this.#records.values()]) {
      const id = rec.view.requestId;
      if (rec.view.state !== "waiting_for_user" || this.#busy.has(id) || rec.expiresAt === undefined || now < rec.expiresAt) continue;
      this.#finish(id, "dismissed", { error: { code: "PROPOSAL_EXPIRED", message: EXPIRED_MESSAGE } });
    }
  }

  /** A sent batch: asks MetaMask how it went (wallet_getCallsStatus). Other requests come back unchanged. */
  async refresh(requestId: string): Promise<WalletRequestView> {
    const rec = this.#record(requestId);
    const batchId = rec.view.result?.batchId;
    if (rec.view.request.method !== "wallet_sendCalls" || rec.view.state !== "in_wallet" || batchId === undefined || !this.#wallet.getCallsStatus) {
      return rec.view;
    }
    let status: CallsStatus;
    try {
      status = await this.#wallet.getCallsStatus(batchId);
    } catch (err) {
      throw fromProviderError(err);
    }
    const hashes = status.transactionHashes.length > 0 ? { transactionHashes: [...status.transactionHashes] } : {};
    const result: WalletRequestResult = { ...rec.view.result, ...hashes };
    switch (status.status) {
      case "confirmed":
        return this.#finish(requestId, "done", result);
      case "reverted":
        return this.#finish(requestId, "failed", { ...result, error: { code: "RPC_ERROR", message: BATCH_REVERTED_MESSAGE } });
      case "partly_reverted":
        return this.#finish(requestId, "failed", { ...result, error: { code: "RPC_ERROR", message: BATCH_PARTLY_REVERTED_MESSAGE } });
      case "not_sent":
        return this.#finish(requestId, "failed", { ...result, error: { code: "RPC_ERROR", message: BATCH_NOT_SENT_MESSAGE } });
      default:
        return status.transactionHashes.length > 0 ? this.#finish(requestId, "in_wallet", result) : rec.view;
    }
  }

  /**
   * "My schedules": the connected account's permissions on the app's network, from MetaMask's list
   * merged with the ones this app asked for. Never throws for a missing wallet: the note says why the
   * list is empty.
   */
  async schedules(): Promise<PermissionsListResult> {
    const chainId = this.#network.chainId;
    const wallet = this.#identity();
    const empty = (account: Address | null, note: string): PermissionsListResult => ({ account, chainId, schedules: [], unreadable: 0, note: forWallet(note, wallet) });
    let found: Address | null;
    let walletChain: number;
    try {
      found = await this.#wallet.getAccount();
      walletChain = found ? await this.#wallet.getChainId() : chainId;
    } catch {
      return empty(null, "MetaMask did not answer, so permissions cannot be listed. Unlock MetaMask, then try again.");
    }
    if (!found) return empty(null, "No wallet account is connected, so no permissions are shown. Connect MetaMask in the app to see them.");
    const account = getAddress(found);
    if (walletChain !== chainId) {
      return empty(account, `MetaMask is on another network than the app, so permissions cannot be checked. Switch MetaMask to ${this.#network.name} to see them.`);
    }

    const entries = new Map<string, { info: GrantedPermissionInfo; source: ScheduleView["source"]; record?: RequestRecord }>();
    for (const record of this.#records.values()) {
      const info = record.view.result?.permission;
      if (record.view.state !== "done" || !info || info.chainId !== chainId || !sameAddress(record.account, account)) continue;
      entries.set(info.permissionId.toLowerCase(), { info, source: "app", record });
    }
    let unreadable = 0;
    let listed = wallet.metaMask;
    // Only MetaMask lists permissions; another wallet would refuse or never answer the question.
    if (wallet.metaMask) try {
      const granted = await withTimeout(getGrantedPermissions(this.#provider), LIST_TIMEOUT_MS);
      unreadable += granted.unreadable;
      for (const response of granted.responses) {
        if (response.chainId !== chainId) continue;
        const info = readGrantedPermission(response, this.#framework, this.#tokens);
        const leaf = info.delegations[0];
        const mine = (response.from !== undefined && sameAddress(response.from, account)) || (leaf !== undefined && sameAddress(leaf.delegator, account));
        if (!mine) continue;
        const key = info.permissionId.toLowerCase();
        const known = entries.get(key);
        entries.set(key, known ? { ...known, source: "both" } : { info, source: "metamask" });
      }
    } catch {
      listed = false;
    }

    const [blockTime, appKey] = await Promise.all([
      this.#wallet.getLatestBlockTimestamp().then(Number, () => null),
      this.#appKey(account, chainId).then((k) => getAddress(k), () => null),
    ]);
    const all = [...entries.values()];
    const statuses = await Promise.all(all.map((e) => this.#scheduleStatus(e.info, blockTime, e.record?.view.result?.ticket)));
    const budgets = this.#budgets?.(account, chainId) ?? [];
    const schedules: ScheduleView[] = [];
    for (const [i, { info, source, record }] of all.entries()) {
      const status = statuses[i] ?? "unknown";
      const delegateIsAppKey = appKey !== null && sameAddress(info.delegate, appKey);
      const ticket = record?.view.result?.ticket;
      const claimLink = ticket?.cancelled ? undefined : record?.view.result?.claimLink;
      const described = describePermission(info, delegateIsAppKey, claimLink !== undefined);
      if (ticket) {
        const budget = budgets.find((g) => g.delegationHash.toLowerCase() === ticket.budgetId.toLowerCase());
        described.details = described.details.map((d) =>
          d.label === "Who can use it"
            ? { label: d.label, value: `This app's own key (Pay now), and anyone with the claim link. ${isOnceOnly(this.#framework, info.delegations[0]?.caveats ?? []) ? "It pays once." : "It pays at most its amount each period."}` }
            : d,
        );
        described.details.push({
          label: "Inside your spend limit",
          value: budget && info.asset.kind !== "unknown" ? budgetText(budget, info.asset) : "A spend limit this browser no longer has saved.",
        });
        if (ticket.cancelled) described.details.push({ label: "Cancelled", value: ticket.cancelled.how === "deleted" ? "The app deleted it before its claim link was shared." : "Turned off on the network by the app's own key." });
      }
      schedules.push({
        permissionId: info.permissionId,
        ...(record ? { feature: record.view.feature } : {}),
        title: record?.view.title ?? described.title,
        status,
        delegate: info.delegate,
        delegateIsAppKey,
        details: described.details,
        ...(claimLink !== undefined ? { claimLink } : {}),
        permission: info,
        source,
        ...(ticket ? { ticket: { budgetId: ticket.budgetId, shared: ticket.shared === true } } : {}),
      });
    }
    const notes = [schedules.length === 1 ? "1 permission found." : `${schedules.length} permissions found.`];
    if (!wallet.metaMask) {
      notes.push(
        `Permissions are a MetaMask feature and the connected wallet is ${wallet.name}, so only the ones this app asked for earlier (through MetaMask) are shown. They keep working on the network until they end or are turned off; new ones need MetaMask in this browser.`,
      );
    } else if (!listed) notes.push("MetaMask did not list its permissions, so only the ones this app asked for are shown.");
    if (unreadable > 0) notes.push(`${unreadable} permission${unreadable === 1 ? "" : "s"} MetaMask listed could not be read.`);
    return { account, chainId, schedules, unreadable, note: notes.join(" ") };
  }

  /** The user pressed Revoke in Activity: makes the revoke request and sends it to MetaMask at once. */
  revokeNow(permissionId: Hex): Promise<WalletRequestView> {
    return this.#sendNow(this.#propose(revokePermissionArgs, { permissionId }, (a, ctx) => this.#revokePermission(a.permissionId, ctx), "user", undefined, true), new AccessLayerError("PERMISSION_NOT_FOUND", PERMISSION_NOT_FOUND_MESSAGE));
  }

  /** The upgrade to the MetaMask smart account, when the user presses an Upgrade button: MetaMask opens at once. */
  upgradeNow(): Promise<WalletRequestView> {
    return this.#sendNow(this.#propose(upgradeArgs, {}, (_a, ctx) => this.#upgrade(ctx), "user", "smart_account_upgrade", true));
  }

  /**
   * A request the user's own button sends at once (revokeNow, upgradeNow). It is made already with the wallet, so it
   * never waits as a card (the approval window shows only waiting ones); one that fails before reaching the wallet
   * ends as failed rather than staying open.
   */
  async #sendNow(proposed: Promise<AutomationProposeOutcome>, unclear?: AccessLayerError): Promise<WalletRequestView> {
    const outcome = await proposed;
    switch (outcome.status) {
      case "invalid":
        throw new AccessLayerError(outcome.error.code, outcome.error.message, outcome.error.details ?? []);
      case "nothing_to_do":
        throw new AccessLayerError("INVALID_STATE", outcome.message);
      case "needs_clarification":
        throw unclear ?? new AccessLayerError("INVALID_STATE", outcome.questions.join(" "));
    }
    try {
      return await this.#send(outcome.requestId, []);
    } catch (err) {
      this.#finish(outcome.requestId, "failed", { error: toErrorInfo(err) });
      throw err;
    }
  }

  /** The user copied a ticket's claim link: from now on only an on-chain cancel stops it. */
  markShared(permissionId: Hex): void {
    const found = this.#ticketRecord(permissionId);
    if (!found || found.ticket.shared) return;
    this.#finish(found.rec.view.requestId, found.rec.view.state, { ...found.rec.view.result, ticket: { ...found.ticket, shared: true } });
  }

  /**
   * The user pressed Cancel on a ticket. Never shared: the app deletes its signature and claim link, so
   * nothing can pay it, and returns "deleted". Shared: returns the delegation for the app's key to turn
   * off on the network (DelegationManager.disableDelegation, sent by the page); the page then calls
   * ticketCancelled.
   */
  cancelTicket(permissionId: Hex): { readonly deleted: true } | { readonly onChain: DecodedDelegation } {
    const found = this.#ticketRecord(permissionId);
    if (!found || found.ticket.cancelled) throw new AccessLayerError("INVALID_STATE", NOT_A_TICKET_MESSAGE);
    const { rec, ticket } = found;
    const permission = rec.view.result?.permission;
    if (ticket.shared) {
      const leaf = permission?.delegations[0];
      if (!leaf) throw new AccessLayerError("INVALID_STATE", NOT_A_TICKET_MESSAGE);
      return { onChain: leaf };
    }
    const rest = withoutClaimLink(rec.view.result);
    const forgotten = permission ? { ...permission, context: "0x" as Hex, delegations: [] } : undefined;
    this.#finish(rec.view.requestId, rec.view.state, { ...rest, ...(forgotten ? { permission: forgotten } : {}), ticket: { ...ticket, cancelled: { how: "deleted", at: this.#now() } } });
    return { deleted: true };
  }

  /** The app's key turned the ticket off on the network (`hash`: the confirmed transaction). */
  ticketCancelled(permissionId: Hex, hash: Hex): void {
    const found = this.#ticketRecord(permissionId);
    if (!found || found.ticket.cancelled) return;
    const rest = withoutClaimLink(found.rec.view.result);
    this.#finish(found.rec.view.requestId, found.rec.view.state, { ...rest, ticket: { ...found.ticket, cancelled: { how: "on_chain", at: this.#now(), hash } } });
  }

  #ticketRecord(permissionId: Hex): { rec: RequestRecord; ticket: IssuedTicket } | null {
    const id = typeof permissionId === "string" ? permissionId.toLowerCase() : "";
    for (const rec of this.#records.values()) {
      const ticket = rec.view.result?.ticket;
      if (ticket && ticket.ticketId.toLowerCase() === id) return { rec, ticket };
    }
    return null;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /* ---------------------------------------------------------------- proposals */

  async #propose<T>(
    schema: z.ZodType<T>,
    args: unknown,
    build: (a: T, ctx: Ctx) => Promise<Draft>,
    from: "agent" | "user",
    feature?: AutomationFeature,
    sendAtOnce = false,
  ): Promise<AutomationProposeOutcome> {
    try {
      if (this.#guard.paused()) throw new AccessLayerError("PROPOSALS_PAUSED", PAUSED_MESSAGE);
      // First, before any wallet read: a MetaMask feature is refused for another wallet whatever its state.
      const wallet = this.#identity();
      if (feature && METAMASK_ONLY.has(feature) && !wallet.metaMask) throw new AccessLayerError("UNSUPPORTED_ACTION", metaMaskOnlyMessage(wallet));
      const a = parseArgs(schema, args);
      const ctx = await this.#walletContext(from);
      const draft = await build(a, ctx);
      await this.#assertWalletCan(draft.feature, ctx);
      if (PAYING.has(draft.feature) && !draft.payments?.length) throw new AccessLayerError("UNSUPPORTED_ACTION", UNCHECKED_MESSAGE);
      const reason = (a as { reason?: unknown }).reason;
      const note = typeof reason === "string" ? reason.trim() : "";
      const view = this.#add(draft, ctx, note, sendAtOnce ? "in_wallet" : "waiting_for_user");
      const awaiting = draft.request.method === "app_key_ticket" ? AWAITING_APPROVAL_MESSAGE : AWAITING_USER_MESSAGE;
      return {
        status: "awaiting_user_in_wallet",
        requestId: view.requestId,
        title: view.title,
        summary: view.summary,
        worstCase: view.worstCase,
        message: forWallet(draft.needsSmartAccount ? WAITS_FOR_UPGRADE_MESSAGE : awaiting, ctx.wallet),
      };
    } catch (err) {
      if (err instanceof Clarify) return { status: "needs_clarification", questions: err.questions };
      const wallet = this.#identity();
      if (err instanceof NothingToDo) return { status: "nothing_to_do", message: forWallet(err.message, wallet) };
      const error = toErrorInfo(err);
      return { status: "invalid", error: { ...error, message: forWallet(error.message, wallet) } };
    }
  }

  /** The payment passes every transfer check, for exactly the recipient and amount this card shows. */
  /**
   * `when`: how and when the payment is made, written by code for the intent layer's judge (intent-v13), which
   * otherwise judges it as one payment now ("every week, from … until …").
   */
  /** `amount`: undefined for a dollar amount (`args.amountUsd`), which the checks convert to ETH at the app's own price. */
  async #checked(ctx: Ctx, args: PaymentArgs, to: Party, amount: bigint | undefined, asset: AutomationAsset, later: boolean, when?: string, timing?: "later" | "repeat"): Promise<CheckedPayment> {
    const g = await this.#guard.checkPayment(args, { from: ctx.from, purpose: "propose", later, ...(when !== undefined ? { when } : {}), ...(timing !== undefined ? { timing } : {}) });
    if (g.kind === "clarification") throw new Clarify(g.questions);
    if (g.kind === "refused") throw new AccessLayerError(g.error.code, g.error.message, g.error.details ?? []);
    const sameToken = asset.kind === "native" ? g.token === null : g.token !== null && sameAddress(g.token, asset.token);
    const converted = amount === undefined;
    if (!sameAddress(g.recipient, to.address) || (!converted && g.amount !== amount) || converted !== (g.conversion !== undefined) || !sameToken) {
      throw new AccessLayerError("INTERNAL", "This payment could not be checked, so nothing was prepared. Ask again; if it keeps happening, the app needs fixing.");
    }
    return {
      // Checked again when the user opens MetaMask: a dollar amount as the ETH it was converted to, the amount the card shows.
      args: g.conversion ? paymentArgs(args.recipient, formatUnits(g.amount, 18), asset) : args,
      from: ctx.from,
      later,
      recipient: g.recipient,
      amount: g.amount,
      ...(g.claim !== undefined ? { claim: g.claim } : {}),
      checks: g.checks,
      confirmations: g.confirmations,
      ...(g.conversion ? { conversion: g.conversion } : {}),
    };
  }

  /** One checked payment of `amount` per distinct recipient. */
  async #checkedEach(ctx: Ctx, raws: readonly string[], rawAmount: string, amount: bigint, asset: AutomationAsset, when?: string): Promise<CheckedPayment[]> {
    const out: CheckedPayment[] = [];
    for (const raw of raws) {
      const to = this.#party(raw, "recipient");
      if (!out.some((p) => sameAddress(p.recipient, to.address))) out.push(await this.#checked(ctx, paymentArgs(raw, rawAmount, asset), to, amount, asset, true, when));
    }
    return out;
  }

  /** A transfer's Proceed rules, before the card goes to MetaMask. */
  async #assertConfirmable(requestId: string, confirmedFields: readonly string[]): Promise<void> {
    const rec = this.#record(requestId);
    const now = this.#now();
    const fail = (code: AccessLayerErrorCode, message: string): never => {
      this.#finish(requestId, "failed", { error: { code, message } });
      throw new AccessLayerError(code, message);
    };
    if (rec.expiresAt !== undefined && now >= rec.expiresAt) fail("PROPOSAL_EXPIRED", EXPIRED_MESSAGE);
    for (const p of rec.payments ?? []) {
      const unconfirmed = p.confirmations.filter((c) => !confirmedFields.includes(c.field));
      if (unconfirmed.length > 0) {
        throw new AccessLayerError(
          "CONFIRMATION_REQUIRED",
          "Some values did not come from you. Tick each highlighted value on the card to confirm it, then press Open MetaMask.",
          unconfirmed.map((c) => c.prompt),
        );
      }
      // The request behind the card was vouched for when it was made, and its values by the ticks above. Matching it
      // against the user's messages again would refuse it: proposing the card already used that request. So only the policy and
      // recipient checks run again, as for the user's own values.
      const again = await this.#guard.checkPayment(p.args, { from: "user", purpose: "check", later: p.later });
      if (again.kind !== "ok" || !sameAddress(again.recipient, p.recipient) || again.amount !== p.amount) fail("REVALIDATION_FAILED", RECHECK_FAILED_MESSAGE);
    }
  }

  /** M1: pay once on a date. A periodic permission whose single period is the claim window. */
  async #scheduled(a: z.infer<typeof scheduledArgs>, ctx: Ctx): Promise<Draft> {
    const asset = this.#asset(a.token);
    const fixed = fixedAmount(a, asset);
    const to = this.#party(a.recipient, "recipient");
    // error-message-ok: model-facing; the model gives the date again
    const differs = dayDiffersFromWords(a.date, this.#currentUserRequest?.() ?? "", ctx.nowMs);
    if (differs) throw new AccessLayerError("INVALID_ARGUMENTS", differs);
    const start = parseUserDate(a.date, ctx.nowMs);
    const window = (a.windowDays ?? 7) * DAY;
    const expiry = start + window;
    const delegate = await this.#delegate(ctx);
    const payment = await this.#checked(ctx, amountArgs(a.recipient, a, asset), to, fixed, asset, true, `once, later: scheduled for ${formatExactDate(start)}`, "later");
    const amount = payment.amount;
    const amt = amountText(amount, asset);
    const title = `Pay ${who(to)} ${amt} on ${dateTitle(start)}`;
    const between = `between ${formatExactDate(start)} and ${formatExactDate(expiry)}`;
    // Inside a spend limit: a ticket the app's key signs, with no MetaMask screen. Otherwise a permission of its own.
    const found = asset.kind === "native" ? await this.#budgetFor(ctx, { payee: to.address, amount, startTime: start, expiry }) : { none: true as const };
    if ("budget" in found) return this.#ticketDraft({ budget: found.budget, to, amount, asset, start, expiry, title, payment });
    const budgetRow = this.#budgetHint(found, asset);
    return this.#permissionDraft(ctx, {
      payments: [payment],
      feature: "scheduled_payment",
      spec: { ...this.#specBase(ctx, delegate, asset, start, expiry, [to], title), kind: "periodic", periodAmount: amount, periodSeconds: window },
      delegateIsAppKey: delegate.isAppKey,
      title,
      summary: `MetaMask will be asked to let ${delegate.text} pay ${amt} to ${full(to)} once, ${between}.`,
      worstCase: `At most ${amt} can leave your wallet, only to ${full(to)}, only ${between}, once.`,
      details: [
        { label: "To", value: full(to) },
        { label: "Amount", value: `${amt}, once` },
        ...dollarRows(payment),
        { label: "Can be paid from", value: formatExactDate(start) },
        { label: "Ends", value: `${formatExactDate(expiry)} (${formatDuration(window)} to pay it)` },
        ...payRows(to),
        ...budgetRow,
      ],
    });
  }

  /**
   * M1 or M2 inside a spend limit: the card for a ticket (`every`: recurring). Only the card's Approve signs
   * it (#sendTicket).
   */
  #ticketDraft(t: {
    budget: Grant;
    to: Party;
    amount: bigint;
    asset: AutomationAsset;
    start: number;
    expiry: number;
    title: string;
    payment: CheckedPayment;
    every?: { seconds: number; text: string; count: number };
  }): Draft {
    const { budget, to, asset, every } = t;
    const amt = amountText(t.amount, asset);
    const between = `between ${formatExactDate(t.start)} and ${formatExactDate(t.expiry)}`;
    const shared = [
      ...dollarRows(t.payment),
      { label: "Inside your spend limit", value: `${budgetText(budget, asset)}. Scheduled and automatic payments share it.` },
      ...payRows(to, "Once you approve"),
      { label: "Cancel", value: "Cancel it in Activity, with no MetaMask screen. Revoking the spend limit ends every payment inside it." },
    ];
    const ticket: TicketRequest = {
      budgetId: budget.delegationHash,
      payee: to.address,
      asset,
      amount: t.amount,
      ...(every ? { periodSeconds: every.seconds } : {}),
      startTime: t.start,
      expiry: t.expiry,
    };
    if (every) {
      const total = amountText(t.amount * BigInt(every.count), asset);
      return {
        feature: "recurring_payment",
        title: t.title,
        summary: `This app's own key will sign this payment inside your spend limit, so MetaMask does not open: up to ${amt} every ${every.text} to ${full(to)}, from ${formatExactDate(t.start)} until ${formatExactDate(t.expiry)}.`,
        worstCase: `At most ${amt} per ${every.text}, only to ${full(to)}, until ${formatExactDate(t.expiry)}: at most ${every.count} payment${every.count === 1 ? "" : "s"}, ${total} in total. The network also refuses anything your spend limit does not allow.`,
        details: [
          { label: "To", value: full(to) },
          { label: "Amount", value: `Up to ${amt} every ${every.text}` },
          { label: "Starts", value: formatExactDate(t.start) },
          { label: "Ends", value: formatExactDate(t.expiry) },
          { label: "Most in total", value: `${total} (${every.count} period${every.count === 1 ? "" : "s"})` },
          ...shared,
        ],
        request: { method: "app_key_ticket", ticket },
        delegateIsAppKey: true,
        payments: [t.payment],
      };
    }
    return {
      feature: "scheduled_payment",
      title: t.title,
      summary: `This app's own key will sign this payment inside your spend limit, so MetaMask does not open: ${amt} to ${full(to)} once, ${between}.`,
      worstCase: `At most ${amt} can leave your wallet, only to ${full(to)}, only ${between}, once. The network also refuses anything your spend limit does not allow.`,
      details: [
        { label: "To", value: full(to) },
        { label: "Amount", value: `${amt}, once` },
        { label: "Can be paid from", value: formatExactDate(t.start) },
        { label: "Ends", value: `${formatExactDate(t.expiry)} (${formatDuration(t.expiry - t.start)} to pay it)` },
        ...shared,
      ],
      request: { method: "app_key_ticket", ticket },
      delegateIsAppKey: true,
      payments: [t.payment],
    };
  }

  /** The row a payment card shows when it could not use a spend limit, or when there is none to use. */
  #budgetHint(found: { budget: Grant } | { why: string } | { none: true }, asset: AutomationAsset): DetailRow[] {
    if ("why" in found) return [{ label: "Spend limit not used", value: `${found.why} So MetaMask is asked for this payment on its own.` }];
    if ("none" in found && this.#budgets && this.#issueTicket && asset.kind === "native") {
      return [{ label: "Fewer clicks", value: "Ask the assistant for a spend limit for the people you pay often. Later scheduled and recurring payments to them inside it need no MetaMask screen." }];
    }
    return [];
  }

  /**
   * A live spend limit of this account that the payment fits as a ticket (`only`: that one). `why`: there
   * are live spend limits but none fits, and why (preferring one that lists the payee). `none`: no live spend limit.
   */
  async #budgetFor(ctx: Ctx, terms: TicketTerms, only?: Hex): Promise<{ budget: Grant } | { why: string } | { none: true }> {
    if (!this.#budgets || !this.#issueTicket) return { none: true };
    const nowS = Math.floor(ctx.nowMs / 1000);
    let appKey: Address;
    try {
      appKey = getAddress(await this.#appKey(ctx.account, ctx.chainId));
    } catch {
      return { none: true };
    }
    const live: Grant[] = [];
    for (const g of this.#budgets(ctx.account, ctx.chainId)) {
      if (only !== undefined && g.delegationHash.toLowerCase() !== only.toLowerCase()) continue;
      if (g.chainId !== ctx.chainId || !sameAddress(g.account, ctx.account) || !sameAddress(g.sessionAccount, appKey) || g.expiry <= nowS) continue;
      if (!sameAddress(g.delegationManager, this.#framework.delegationManager) || g.payees.length === 0) continue;
      if ((await this.#disabled(g.delegationHash)) !== false) continue;
      live.push(g);
    }
    if (live.length === 0) return only !== undefined ? { why: "Your spend limit was revoked, has ended or could not be checked." } : { none: true };
    let why: TicketMisfit | undefined;
    for (const g of live) {
      const fit = ticketFits(g, this.#promised(g.delegationHash), terms);
      if (fit.ok) return { budget: g };
      if (why === undefined || fit.why !== "not_a_payee") why = fit.why;
    }
    return { why: MISFIT_TEXT[why ?? "not_a_payee"] };
  }

  /** Tickets made under this spend limit and not cancelled (paid or not). */
  #promised(budgetId: Hex): PromisedTicket[] {
    const out: PromisedTicket[] = [];
    for (const r of this.#records.values()) {
      const t = r.view.result?.ticket;
      if (!t || t.cancelled || t.budgetId.toLowerCase() !== budgetId.toLowerCase() || r.view.request.method !== "app_key_ticket") continue;
      const req = r.view.request.ticket;
      out.push({ amount: req.amount, startTime: req.startTime, expiry: req.expiry, ...(req.periodSeconds !== undefined ? { periodSeconds: req.periodSeconds } : {}) });
    }
    return out;
  }

  /** M2 recurring payment or subscription, M4 pocket money: X every period until the end date. */
  async #recurring(a: z.infer<typeof recurringArgs>, ctx: Ctx): Promise<Draft> {
    const asset = this.#asset(a.token);
    const fixed = fixedAmount(a, asset);
    const to = this.#party(a.recipient, "recipient");
    const { start, expiry } = this.#window(a.startDate, a.endDate, ctx);
    const period = everySeconds(a.every) as number; // everyArg already checked the form
    const count = Math.ceil((expiry - start) / period);
    const delegate = await this.#delegate(ctx);
    const payment = await this.#checked(ctx, amountArgs(a.recipient, a, asset), to, fixed, asset, true, `every ${a.every}, from ${formatExactDate(start)} until ${formatExactDate(expiry)} (a recurring payment)`, "repeat");
    const amount = payment.amount;
    const amt = amountText(amount, asset);
    const total = amountText(amount * BigInt(count), asset);
    const title = `Pay ${who(to)} ${amt} every ${a.every} until ${dateTitle(expiry)}`;
    const found = asset.kind === "native" ? await this.#budgetFor(ctx, { payee: to.address, amount, startTime: start, expiry, periodSeconds: period }) : { none: true as const };
    if ("budget" in found) return this.#ticketDraft({ budget: found.budget, to, amount, asset, start, expiry, title, payment, every: { seconds: period, text: a.every, count } });
    const budgetRow = this.#budgetHint(found, asset);
    return this.#permissionDraft(ctx, {
      payments: [payment],
      feature: "recurring_payment",
      spec: { ...this.#specBase(ctx, delegate, asset, start, expiry, [to], title), kind: "periodic", periodAmount: amount, periodSeconds: period },
      delegateIsAppKey: delegate.isAppKey,
      title,
      summary: `MetaMask will be asked to let ${delegate.text} pay up to ${amt} every ${a.every} to ${full(to)}, from ${formatExactDate(start)} until ${formatExactDate(expiry)}.`,
      worstCase: `At most ${amt} per ${a.every}, only to ${full(to)}, until ${formatExactDate(expiry)}: at most ${count} payment${count === 1 ? "" : "s"}, ${total} in total.`,
      details: [
        { label: "To", value: full(to) },
        { label: "Amount", value: `Up to ${amt} every ${a.every}` },
        ...dollarRows(payment),
        { label: "Starts", value: formatExactDate(start) },
        { label: "Ends", value: formatExactDate(expiry) },
        { label: "Most in total", value: `${total} (${count} period${count === 1 ? "" : "s"})` },
        ...payRows(to),
        ...budgetRow,
      ],
    });
  }

  /** M5 salary stream: an optional first amount, then the rest released every second until the end date. */
  async #stream(a: z.infer<typeof streamArgs>, ctx: Ctx): Promise<Draft> {
    const asset = this.#asset(a.token);
    const total = toUnits(a.totalAmount, asset, "The total");
    const initial = a.initialAmount !== undefined ? toUnits(a.initialAmount, asset, "The amount paid at the start", true) : 0n;
    if (initial >= total) {
      throw new AccessLayerError(
        "INVALID_ARGUMENTS",
        "The amount paid at the start must be less than the total, so nothing was prepared. Lower it or raise the total, then ask again.",
      );
    }
    const to = this.#party(a.recipient, "recipient");
    const { start, expiry } = this.#window(a.startDate, a.endDate, ctx);
    const perSecond = (total - initial) / BigInt(expiry - start);
    if (perSecond === 0n) {
      throw new AccessLayerError(
        "INVALID_ARGUMENTS",
        `${amountText(total, asset)} is too little to release every second over ${formatDuration(expiry - start)}, so nothing was prepared. Give a larger total or a shorter time, then ask again.`,
      );
    }
    const delegate = await this.#delegate(ctx);
    const tot = amountText(total, asset);
    const title = `Stream ${tot} to ${who(to)} until ${dateTitle(expiry)}`;
    const first = initial > 0n ? `${amountText(initial, asset)} at the start, then ` : "";
    const payment = await this.#checked(ctx, paymentArgs(a.recipient, a.totalAmount, asset), to, total, asset, true, `as a stream: this total is released gradually from ${formatExactDate(start)} until ${formatExactDate(expiry)}`);
    return this.#permissionDraft(ctx, {
      payments: [payment],
      feature: "stream_payment",
      spec: {
        ...this.#specBase(ctx, delegate, asset, start, expiry, [to], title),
        kind: "stream",
        initialAmount: initial,
        maxAmount: total,
        amountPerSecond: perSecond,
      },
      delegateIsAppKey: delegate.isAppKey,
      title,
      summary: `MetaMask will be asked to let ${delegate.text} release up to ${tot} to ${full(to)}: ${first}about ${amountText(perSecond * BigInt(DAY), asset)} a day, from ${formatExactDate(start)} until ${formatExactDate(expiry)}.`,
      worstCase: `At most ${tot} in total can leave your wallet, only to ${full(to)}, released gradually until ${formatExactDate(expiry)}.`,
      details: [
        { label: "To", value: full(to) },
        { label: "Total", value: tot },
        ...(initial > 0n ? [{ label: "At the start", value: amountText(initial, asset) }] : []),
        { label: "Released", value: `About ${amountText(perSecond * BigInt(DAY), asset)} a day (${amountText(perSecond, asset)} a second)` },
        { label: "Starts", value: formatExactDate(start) },
        { label: "Ends", value: formatExactDate(expiry) },
        ...payRows(to),
      ],
    });
  }

  /** M6 use-it-or-lose-it budget, M7 expiring token permission: X in total until the end date. */
  async #budget(a: z.infer<typeof budgetArgs>, ctx: Ctx): Promise<Draft> {
    const asset = this.#asset(a.token);
    const amount = toUnits(a.amount, asset, "The budget");
    const payees = distinct(this.#parties(a.recipients ?? [], "recipient"));
    if (asset.kind === "erc20" && payees.length > 1) {
      throw new AccessLayerError(
        "INVALID_ARGUMENTS",
        "A token budget can name only one recipient (a MetaMask limit), so nothing was prepared. Ask for one budget per recipient.",
      );
    }
    const { start, expiry } = this.#window(a.startDate, a.endDate, ctx);
    let delegate: Delegate;
    if (a.spender === undefined || /^app$/i.test(a.spender.trim())) delegate = await this.#delegate(ctx);
    else {
      const key = this.#party(a.spender, "spender");
      delegate = { address: key.address, isAppKey: false, text: `the key ${full(key)}` };
    }
    const support = await this.#support(ctx.chainId);
    const allowance: ExecutionPermissionType = asset.kind === "native" ? "native-token-allowance" : "erc20-token-allowance";
    const amt = amountText(amount, asset);
    const toWhom = payees.length === 0 ? "to any address" : `only to ${payees.map(full).join(", ")}`;
    const title = `Budget of ${amt} until ${dateTitle(expiry)}`;
    const base = this.#specBase(ctx, delegate, asset, start, expiry, payees, title);
    // MetaMask's own allowance type when it offers it; otherwise one period that covers the whole time.
    const spec: PermissionSpec =
      support.answered && support.types.includes(allowance)
        ? { ...base, kind: "allowance", allowanceAmount: amount }
        : { ...base, kind: "periodic", periodAmount: amount, periodSeconds: expiry - start };
    const payments = await this.#checkedEach(ctx, a.recipients ?? [], a.amount, amount, asset, `as a spending budget: the app may pay up to this in total, from ${formatExactDate(start)} until ${formatExactDate(expiry)}`);
    return this.#permissionDraft(ctx, {
      payments,
      feature: "spending_budget",
      spec,
      delegateIsAppKey: delegate.isAppKey,
      title,
      summary: `MetaMask will be asked to let ${delegate.text} spend up to ${amt} in total ${toWhom}, from ${formatExactDate(start)} until ${formatExactDate(expiry)}.`,
      worstCase: `At most ${amt} can leave your wallet, ${toWhom}, until ${formatExactDate(expiry)}; anything unspent then expires.`,
      details: [
        { label: "Budget", value: `${amt} in total` },
        { label: "Recipients", value: payees.length === 0 ? "Any address: whoever holds the key can send it anywhere." : payees.map(full).join(", ") },
        { label: "Starts", value: formatExactDate(start) },
        { label: "Ends", value: formatExactDate(expiry) },
        { label: "Who can spend it", value: capitalize(delegate.text) },
      ],
      support,
    });
  }

  /** M3: the app's own key may pay the listed recipients up to X per period; saved for automatic payments once granted. */
  async #spendLimit(a: z.infer<typeof spendLimitArgs>, ctx: Ctx): Promise<Draft> {
    const asset = this.#asset(a.token);
    const amount = toUnits(a.amount, asset, "The limit");
    const payees = distinct(this.#parties(a.recipients, "recipient"));
    if (asset.kind === "erc20" && payees.length !== 1) {
      throw new AccessLayerError(
        "INVALID_ARGUMENTS",
        "A token spend limit must name exactly one recipient (a MetaMask limit), so nothing was prepared. Ask for one limit per recipient.",
      );
    }
    const { start, expiry } = this.#window(undefined, a.endDate, ctx);
    const period = everySeconds(a.every) as number; // everyArg already checked the form
    const count = Math.ceil((expiry - start) / period);
    const delegate = await this.#delegate(ctx);
    const amt = amountText(amount, asset);
    const names = payees.map(who).join(", ");
    const title = `Let the app pay ${names} up to ${amt} every ${a.every}`;
    const spec: PermissionSpec = {
      ...this.#specBase(ctx, delegate, asset, start, expiry, payees, title),
      kind: "periodic",
      periodAmount: amount,
      periodSeconds: period,
    };
    // verifyGrant checks the grant against this request later; refuse now what it would refuse then.
    const problems = validateGrantRequest(toGrantRequest(spec, ctx.account));
    if (problems.length > 0) throw new AccessLayerError("INVALID_ARGUMENTS", `MetaMask cannot be asked for this as it stands, so nothing was prepared. ${problems.join(" ")}`, problems);
    const payments = await this.#checkedEach(ctx, a.recipients, a.amount, amount, asset, `as an allowance: the app may pay up to this every ${a.every}, from ${formatExactDate(start)} until ${formatExactDate(expiry)}`);
    return this.#permissionDraft(ctx, {
      payments,
      feature: "agent_spend_limit",
      spec,
      delegateIsAppKey: true,
      title,
      summary: `MetaMask will be asked to let this app's own key pay up to ${amt} every ${a.every} to ${payees.map(full).join(", ")}, until ${formatExactDate(expiry)}. Scheduled ETH payments to them inside this limit then need no MetaMask screen, and payments the assistant proposes to them can be paid automatically while Automatic payments is on.`,
      worstCase: `At most ${amt} per ${a.every}, only to ${payees.map(full).join(", ")}, until ${formatExactDate(expiry)}: at most ${amountText(amount * BigInt(count), asset)} in total.`,
      details: [
        { label: "Recipients", value: payees.map(full).join(", ") },
        { label: "Limit", value: `Up to ${amt} every ${a.every}` },
        { label: "Starts", value: formatExactDate(start) },
        { label: "Ends", value: formatExactDate(expiry) },
        { label: "Who pays", value: "This app's own key: scheduled payments you approve in the app, and the assistant's payments while Automatic payments is on." },
      ],
    });
  }

  /** Part of M10: approve(spender, 0) for the given approvals, or for every live one. */
  async #revokeApprovals(a: z.infer<typeof revokeApprovalsArgs>, ctx: Ctx): Promise<Draft> {
    const extra: DetailRow[] = [];
    let approvals: LiveApproval[];
    if (a.approvals) {
      approvals = a.approvals.map((x) => ({ ...this.#approvalToken(x.token), spender: spenderAddress(x.spender) }));
    } else {
      const live = await this.#liveApprovals(ctx.account);
      approvals = live.approvals;
      extra.push(...live.rows);
    }
    approvals = distinctApprovals(approvals);
    if (approvals.length === 0) throw new NothingToDo("No token approvals were found to remove, so there is nothing to send to MetaMask.");
    // The agent named them: ask it for fewer. Found here (all live ones): the rest go in a next request.
    if (a.approvals && approvals.length > MAX_AUTOMATION_BATCH_CALLS) throw new AccessLayerError("BATCH_TOO_LARGE", TOO_MANY_CALLS_MESSAGE);
    const left = Math.max(0, approvals.length - MAX_AUTOMATION_BATCH_CALLS);
    approvals = approvals.slice(0, MAX_AUTOMATION_BATCH_CALLS);
    if (left > 0) extra.push({ label: "Not in this request", value: `${left} more approvals; ask again after this one is done to remove them.` });
    const labels = approvals.map(revokeLabel);
    const n = approvals.length;
    return {
      feature: "revoke_approvals",
      title: n === 1 ? "Remove 1 token approval" : `Remove ${n} token approvals`,
      summary: `MetaMask will be asked to set ${n === 1 ? "this approval" : `these ${n} approvals`} back to 0 in one transaction.`,
      worstCase: "Nothing leaves your wallet except the network fee; the approvals are only set back to 0.",
      details: [...stepRows(labels), ...extra],
      request: { method: "wallet_sendCalls", calls: revokeApprovalCalls(approvals), callLabels: labels },
    };
  }

  /** Turns one permission off for good (DelegationManager.disableDelegation). */
  async #revokePermission(permissionId: string, ctx: Ctx): Promise<Draft> {
    const list = await this.schedules();
    const s = list.schedules.find((x) => x.permissionId.toLowerCase() === permissionId.toLowerCase());
    if (!s) throw new AccessLayerError("PERMISSION_NOT_FOUND", PERMISSION_NOT_FOUND_MESSAGE);
    if (s.status === "revoked") throw new NothingToDo("This permission is already turned off, so there is nothing to send to MetaMask.");
    const call = this.#disableCall(s.permission, ctx.account);
    const label = `Turn off the permission "${s.title}" for good`;
    return {
      feature: "revoke_permission",
      title: `Turn off: ${s.title}`,
      summary: "MetaMask will be asked to turn this permission off for good, in one transaction.",
      worstCase: "Nothing leaves your wallet except the network fee; the permission stops working for good.",
      details: [{ label: "Permission", value: s.title }, ...s.details, { label: "Step 1", value: label }],
      request: { method: "wallet_sendCalls", calls: [call], callLabels: [label] },
    };
  }

  /** M10: every live approval to 0, every live permission off, and optionally all balances to a backup address. */
  async #panic(backupAddress: string | undefined, ctx: Ctx): Promise<Draft> {
    const backup = backupAddress !== undefined ? this.#party(backupAddress, "backup address") : null;
    if (backup && sameAddress(backup.address, ctx.account)) {
      throw new AccessLayerError(
        "INVALID_ARGUMENTS",
        "The backup address is the account the balances would leave, so nothing was prepared. Give another address you control, then ask again.",
      );
    }
    const rows: DetailRow[] = [];
    const calls: BatchCall[] = [];
    const labels: string[] = [];

    const live = await this.#liveApprovals(ctx.account);
    const approvals = distinctApprovals(live.approvals);
    rows.push(...live.rows);
    calls.push(...revokeApprovalCalls(approvals));
    labels.push(...approvals.map(revokeLabel));

    const list = await this.schedules();
    let unchecked = 0;
    let permissions = 0;
    for (const s of list.schedules) {
      if (s.status === "revoked" || s.status === "expired") continue;
      // Turning off one that is already off would fail the whole batch, so only checked ones go in.
      if (s.status === "unknown") {
        unchecked += 1;
        continue;
      }
      const leaf = s.permission.delegations[0];
      if (!leaf || !sameAddress(leaf.delegator, ctx.account) || !sameAddress(s.permission.delegationManager, this.#framework.delegationManager)) continue;
      calls.push(this.#disableCall(s.permission, ctx.account));
      labels.push(`Turn off the permission "${s.title}" for good`);
      permissions += 1;
    }
    if (unchecked > 0) {
      rows.push({ label: "Not checked", value: `${unchecked} permission${unchecked === 1 ? "" : "s"} could not be checked and ${unchecked === 1 ? "is" : "are"} not in this request; turn ${unchecked === 1 ? "it" : "them"} off in Activity or in MetaMask.` });
    }

    let moved: string[] = [];
    let payments: CheckedPayment[] = [];
    if (backup && backupAddress !== undefined) {
      const sweep = await this.#sweep(ctx, backup, backupAddress);
      payments = sweep.payments;
      calls.push(...sweep.calls);
      labels.push(...sweep.labels);
      moved = sweep.moved;
      rows.push(...sweep.rows);
    }

    if (calls.length === 0) {
      throw new NothingToDo(
        backup
          ? "No live approvals, permissions or balances were found, so there is nothing to send to MetaMask."
          : "No live token approvals or permissions were found, so there is nothing to send to MetaMask.",
      );
    }
    const left = Math.max(0, calls.length - MAX_AUTOMATION_BATCH_CALLS);
    const keptCalls = calls.slice(0, MAX_AUTOMATION_BATCH_CALLS);
    const keptLabels = labels.slice(0, MAX_AUTOMATION_BATCH_CALLS);
    if (left > 0) rows.push({ label: "Not in this request", value: `${left} more steps; press the panic button again after this one is done.` });
    const parts = [`${approvals.length} approval${approvals.length === 1 ? "" : "s"}`, `${permissions} permission${permissions === 1 ? "" : "s"}`];
    return {
      feature: "panic_button",
      title: backup ? `Panic button: remove ${parts.join(" and ")}, move balances to ${who(backup)}` : `Panic button: remove ${parts.join(" and ")}`,
      summary: `MetaMask will be asked to do ${keptCalls.length} steps in one transaction: all of them happen, or none does.`,
      worstCase:
        backup && moved.length > 0
          ? `Your balances (${moved.join(", ")}) move to ${full(backup)}; apart from that nothing leaves your wallet except the network fee.`
          : "Nothing leaves your wallet except the network fee; approvals and permissions are only turned off.",
      details: [...stepRows(keptLabels), ...rows],
      request: { method: "wallet_sendCalls", calls: keptCalls, callLabels: keptLabels },
      payments,
    };
  }

  /** Upgrade to MetaMask's smart account: two zero-value calls to the account itself in one batch. */
  async #upgrade(ctx: Ctx): Promise<Draft> {
    const status = await this.#smartAccountStatus(ctx);
    switch (status.accountKind) {
      case "metamask_smart_account":
        throw new NothingToDo("Your account is already a MetaMask smart account, so there is nothing to upgrade.");
      case "other_eip7702":
        throw new AccessLayerError(
          "UNSUPPORTED_ACTION",
          `Your account already uses another smart-account contract (${status.delegatedTo ?? "unknown"}), and MetaMask's smart account would replace it, so nothing was prepared. Decide in MetaMask's account settings whether to switch to MetaMask's smart account.`,
        );
      case "contract":
        throw new AccessLayerError(
          "UNSUPPORTED_ACTION",
          "This account is a contract, and a contract cannot become a MetaMask smart account, so nothing was prepared. Connect a normal MetaMask account, then ask again.",
        );
      case "plain":
        break;
    }
    if (status.atomicBatch === "none") {
      throw new AccessLayerError(
        "BATCH_NOT_SUPPORTED",
        "MetaMask cannot send the upgrade from this account on this network, so nothing was prepared. Update MetaMask, or switch to a smart account in MetaMask's account settings.",
      );
    }
    const labels = ["Call your own account with no value (MetaMask upgrades the account first)", "Call your own account again with no value"];
    return {
      feature: "smart_account_upgrade",
      title: "Upgrade your account to a MetaMask smart account",
      summary: "MetaMask will be asked to upgrade your account to its smart account, through two empty calls to your own account in one transaction.",
      worstCase: "Nothing leaves your wallet except the network fee; your account keeps its address and can switch back in MetaMask.",
      details: [
        ...stepRows(labels),
        { label: "Why", value: "Scheduled payments, streams, budgets and spend limits need MetaMask's smart account." },
      ],
      request: { method: "wallet_sendCalls", calls: upgradeCalls(ctx.account), callLabels: labels },
    };
  }

  /** wallet_watchAsset: show a token from the trusted list in MetaMask. */
  #watchToken(a: z.infer<typeof watchArgs>): Draft {
    const asset = this.#asset(a.token);
    if (asset.kind !== "erc20") {
      throw new AccessLayerError("INVALID_ARGUMENTS", "MetaMask always shows ETH, so there is nothing to add. Name a token from the app's trusted list instead.");
    }
    return {
      feature: "watch_token",
      title: `Show ${asset.symbol} in MetaMask`,
      summary: `MetaMask will be asked to add ${asset.symbol} (${asset.token}) to its token list.`,
      worstCase: "Nothing leaves your wallet: MetaMask only adds the token to its list.",
      details: [
        { label: "Token", value: `${asset.symbol} (${asset.token})` },
        { label: "Decimals", value: String(asset.decimals) },
      ],
      request: { method: "wallet_watchAsset", token: { address: asset.token, symbol: asset.symbol, decimals: asset.decimals } },
    };
  }

  /* ---------------------------------------------------------------- reads */

  async #smartAccountStatus(ctx: Ctx): Promise<SmartAccountStatus> {
    const code = await this.#read(() => this.#wallet.getCode(ctx.account));
    const kind = classifyAccount(code, this.#framework);
    const atomicBatch = this.#wallet.getAtomicBatchSupport ? await this.#wallet.getAtomicBatchSupport(ctx.account, ctx.chainId).catch(() => "none" as const) : "none";
    if (!ctx.wallet.metaMask) {
      return {
        account: ctx.account,
        chainId: ctx.chainId,
        wallet: ctx.wallet.name,
        metaMaskFeatures: false,
        accountKind: kind.kind,
        ...(kind.delegatedTo !== undefined ? { delegatedTo: kind.delegatedTo } : {}),
        atomicBatch,
        permissionTypes: [],
        notes: [
          metaMaskOnlyMessage(ctx.wallet).replace(" Nothing was prepared.", ""),
          ...(atomicBatch === "none" ? [`${ctx.wallet.kind === "phone" ? "This phone wallet" : ctx.wallet.name} does not say it can send several calls together, so removing approvals or permissions in one request (and the panic button) is not available with it.`] : []),
        ],
      };
    }
    const support = await this.#support(ctx.chainId);
    const notes: string[] = [];
    switch (kind.kind) {
      case "plain":
        notes.push("Your account is a plain account. Scheduled payments, streams, budgets and spend limits need MetaMask's smart account; a card for one of them shows an Upgrade to smart account button, or upgrade from your account at the top right.");
        break;
      case "other_eip7702":
        notes.push(`Your account uses another smart-account contract (${kind.delegatedTo ?? "unknown"}), not MetaMask's. MetaMask's permissions need MetaMask's own smart account.`);
        break;
      case "contract":
        notes.push("This account is a contract, so MetaMask's permissions and smart account do not apply to it.");
        break;
      case "metamask_smart_account":
        break;
    }
    if (atomicBatch === "none") notes.push("MetaMask cannot send several calls together from this account on this network.");
    if (!support.answered) notes.push("MetaMask did not say which permissions it offers on this network; it may not support them. Update MetaMask to the latest version.");
    else if (support.types.length === 0) notes.push("MetaMask offers no permissions on this network.");
    return {
      account: ctx.account,
      chainId: ctx.chainId,
      wallet: ctx.wallet.name,
      metaMaskFeatures: true,
      accountKind: kind.kind,
      ...(kind.delegatedTo !== undefined ? { delegatedTo: kind.delegatedTo } : {}),
      atomicBatch,
      permissionTypes: support.answered ? [...support.types] : [],
      notes,
    };
  }

  async #requestStatus(args: unknown): Promise<WalletRequestView> {
    const { requestId } = parseArgs(statusArgs, args);
    const view = this.get(requestId);
    if (view.state === "in_wallet" && view.request.method === "wallet_sendCalls") {
      // A batch the user sent: read its status now, so "done" is never reported from an old answer.
      try {
        return await this.refresh(requestId);
      } catch {
        return this.get(requestId);
      }
    }
    return view;
  }

  async #scheduleStatus(info: GrantedPermissionInfo, blockTime: number | null, ticket?: IssuedTicket): Promise<ScheduleStatus> {
    if (!sameAddress(info.delegationManager, this.#framework.delegationManager)) return "unknown";
    if (ticket?.cancelled) return "revoked";
    // A ticket ends with its spend limit too.
    for (const id of ticket ? [info.permissionId, ticket.budgetId] : [info.permissionId]) {
      const disabled = await this.#disabled(id);
      if (disabled === null) return "unknown";
      if (disabled) return "revoked";
    }
    if (ticket && isOnceOnly(this.#framework, info.delegations[0]?.caveats ?? [])) {
      const used = await this.#ticketUses(ticket.ticketId);
      if (used === null) return "unknown";
      if (used > 0n) return "paid";
    }
    if (blockTime === null || info.expiry === null) return "unknown";
    if (info.startTime !== null && blockTime < info.startTime) return "not_started";
    return blockTime >= info.expiry ? "expired" : "active";
  }

  /** DelegationManager.disabledDelegations(id); null when it could not be read. */
  async #disabled(id: Hex): Promise<boolean | null> {
    try {
      const data = encodeFunctionData({ abi: DELEGATION_MANAGER_ABI, functionName: "disabledDelegations", args: [id] });
      const out = await this.#wallet.call({ to: getAddress(this.#framework.delegationManager), data });
      return decodeFunctionResult({ abi: DELEGATION_MANAGER_ABI, functionName: "disabledDelegations", data: out });
    } catch {
      return null;
    }
  }

  /** How many times a ticket was used (LimitedCallsEnforcer); null when it could not be read. */
  async #ticketUses(ticketId: Hex): Promise<bigint | null> {
    try {
      const manager = getAddress(this.#framework.delegationManager);
      const data = encodeFunctionData({ abi: LIMITED_CALLS_ABI, functionName: "callCounts", args: [manager, ticketId] });
      const out = await this.#wallet.call({ to: getAddress(this.#framework.enforcers.LimitedCallsEnforcer), data });
      return decodeFunctionResult({ abi: LIMITED_CALLS_ABI, functionName: "callCounts", data: out });
    } catch {
      return null;
    }
  }

  /** Non-zero approvals of the connected account, from the access layer's own read. */
  async #liveApprovals(account: Address): Promise<{ approvals: LiveApproval[]; rows: DetailRow[] }> {
    let res: AllowancesResult;
    try {
      res = await this.#allowances();
    } catch (err) {
      throw fromProviderError(err);
    }
    if (!sameAddress(res.owner, account)) {
      throw new AccessLayerError("INVALID_STATE", "The approvals the app read belong to another account than the connected one, so nothing was prepared. Reload the page, then ask again.");
    }
    const approvals: LiveApproval[] = [];
    for (const e of res.allowances) {
      if (!/^[0-9]+$/.test(e.allowanceRaw) || BigInt(e.allowanceRaw) === 0n) continue;
      approvals.push({
        token: getAddress(e.token.address),
        symbol: e.token.listed && e.token.symbol ? e.token.symbol : null,
        spender: getAddress(e.spender),
        ...(e.spenderName ? { spenderName: e.spenderName } : {}),
      });
    }
    const rows: DetailRow[] = [];
    if (res.errors.length > 0) {
      rows.push({ label: "Not checked", value: `${res.errors.length} token${res.errors.length === 1 ? "" : "s"} could not be read, so any approvals for ${res.errors.length === 1 ? "it are" : "them are"} not in this request.` });
    }
    if (!res.complete) {
      rows.push({ label: "Older approvals", value: "The app only looked at recent blocks, so older approvals may be missing. Check them on a block explorer's approvals page too." });
    }
    return { approvals, rows };
  }

  /** The panic button's sweep: every listed token's balance and the ETH balance minus a gas reserve. */
  async #sweep(ctx: Ctx, backup: Party, raw: string): Promise<{ calls: BatchCall[]; labels: string[]; moved: string[]; rows: DetailRow[]; payments: CheckedPayment[] }> {
    const account = ctx.account;
    const rows: DetailRow[] = [];
    const tokens: { token: Address; amount: bigint; asset: AutomationAsset }[] = [];
    for (const t of this.#tokens.list()) {
      const asset: AutomationAsset = { kind: "erc20", token: t.address, symbol: t.symbol, decimals: t.decimals };
      try {
        const amount = await this.#tokenBalance(t.address, account);
        if (amount > 0n) tokens.push({ token: t.address, amount, asset });
      } catch {
        rows.push({ label: "Not moved", value: `The ${t.symbol} balance could not be read, so it is not in this request.` });
      }
    }
    const nativeWei = await this.#read(() => this.#wallet.getBalance(account));
    const gasPrice = await this.#read(() => this.#wallet.getGasPrice());
    const reserve = 2n * SWEEP_GAS * gasPrice;
    const calls = sweepCalls(backup.address, { nativeWei, tokens }, reserve);
    const payments: CheckedPayment[] = [];
    for (const t of tokens) payments.push(await this.#checked(ctx, paymentArgs(raw, formatUnits(t.amount, t.asset.decimals), t.asset), backup, t.amount, t.asset, false, "now, as part of moving all funds to the backup address (the panic button)"));
    if (nativeWei > reserve) payments.push(await this.#checked(ctx, paymentArgs(raw, formatUnits(nativeWei - reserve, 18), NATIVE_ASSET), backup, nativeWei - reserve, NATIVE_ASSET, false, "now, as part of moving all funds to the backup address (the panic button)"));
    const labels: string[] = [];
    const moved: string[] = [];
    for (const t of tokens) {
      labels.push(`Move ${amountText(t.amount, t.asset)} to ${full(backup)}`);
      moved.push(amountText(t.amount, t.asset));
    }
    if (nativeWei > reserve) {
      labels.push(`Move ${amountText(nativeWei - reserve, NATIVE_ASSET)} to ${full(backup)}`);
      moved.push(amountText(nativeWei - reserve, NATIVE_ASSET));
      rows.push({ label: "Kept for the fee", value: `${amountText(reserve, NATIVE_ASSET)} stays for the network fee. If MetaMask asks for more, ask again.` });
    }
    return { calls, labels, moved, rows, payments };
  }

  /* ---------------------------------------------------------------- confirm helpers */

  async #sendPermission(requestId: string, ctx: Ctx, spec: PermissionSpec): Promise<WalletRequestView> {
    if (spec.expiry <= Math.floor(ctx.nowMs / 1000)) {
      return this.#finish(requestId, "failed", {
        error: { code: "PROPOSAL_EXPIRED", message: "This permission's end date passed before it was sent, so nothing was sent to MetaMask. Ask the assistant to prepare a new one." },
      });
    }
    this.#finish(requestId, "in_wallet");
    let response: GrantResponse;
    try {
      ({ response } = await requestExecutionPermission(this.#provider, spec));
    } catch (err) {
      if (providerCode(err) === 4100) return this.#finish(requestId, "failed", { error: { code: "UNAUTHORIZED", message: REVOKE_AFTER_4100_MESSAGE } });
      return this.#walletFailed(requestId, err, PERMISSION_UNREADABLE_MESSAGE);
    }
    const rec = this.#record(requestId);
    const permission = readGrantedPermission(response, this.#framework, this.#tokens);
    let result: WalletRequestResult = { permission };
    const details = [...rec.view.details];
    if (rec.delegateIsAppKey && OPEN_CLAIM_FEATURES.has(rec.view.feature) && this.#openClaim) {
      try {
        const context = await this.#openClaim(ctx.account, ctx.chainId, permission.context, permission.delegationManager);
        const ticket = ticketFromPermission({ ...permission, context, delegate: ANY_DELEGATE }, rec.view.title);
        // error-message-ok: caught below, which shows its own message on the card
        if (!ticket) throw new Error("no ticket");
        result = { ...result, claimLink: claimUrl(this.#claimBaseUrl, ticket) };
      } catch {
        details.push({ label: "Claim link", value: "The app could not make a claim link for this permission. You can still pay it with Pay now in Activity." });
      }
    }
    if (rec.view.feature === "agent_spend_limit" && spec.kind === "periodic") {
      const request = toGrantRequest(spec, ctx.account);
      const checked = verifyGrant(request, response, this.#framework);
      if (checked.ok) {
        let saved = true;
        try {
          this.#onAgentGrant?.({ grant: checked.grant, request, notes: checked.notes });
        } catch {
          saved = false;
          details.push({ label: "Not saved", value: "MetaMask granted the limit, but this browser could not save it for automatic payments. Reload the page and ask again, or turn it off in Activity." });
        }
        result = { ...result, savedForAutomaticPayments: saved };
      } else {
        result = { ...result, savedForAutomaticPayments: false };
        details.push({
          label: "Not saved for automatic payments",
          value: `MetaMask granted something other than what was asked, so the app will not use it: ${checked.problems.join(" ")} Turn it off with Revoke in Activity.`,
        });
      }
    }
    return this.#finish(requestId, "done", result, details);
  }

  async #sendBatch(requestId: string, ctx: Ctx, calls: readonly BatchCall[]): Promise<WalletRequestView> {
    const rec = this.#record(requestId);
    if (rec.swapDeadline !== undefined) {
      const blockTime = Number(await this.#read(() => this.#wallet.getLatestBlockTimestamp()));
      if (blockTime >= rec.swapDeadline - 60) {
        return this.#finish(requestId, "failed", {
          error: { code: "PROPOSAL_EXPIRED", message: "The swap's time limit passed before it was sent, so nothing was sent. Ask the assistant to prepare the swap again for a fresh price." },
        });
      }
    }
    if (!this.#wallet.sendCalls) return this.#finish(requestId, "failed", { error: { code: "BATCH_NOT_SUPPORTED", message: NO_BATCHES_MESSAGE } });
    this.#finish(requestId, "in_wallet");
    let batchId: string;
    try {
      batchId = await this.#wallet.sendCalls({ from: ctx.account, chainId: ctx.chainId, calls });
    } catch (err) {
      return this.#walletFailed(requestId, err, BATCH_UNREADABLE_MESSAGE);
    }
    return this.#finish(requestId, "in_wallet", { batchId });
  }

  /** The user pressed Approve on a ticket card: the app's key signs it, if it still fits the spend limit. No MetaMask screen. */
  async #sendTicket(requestId: string, ctx: Ctx, req: TicketRequest): Promise<WalletRequestView> {
    if (req.expiry <= Math.floor(ctx.nowMs / 1000)) return this.#finish(requestId, "failed", { error: { code: "PROPOSAL_EXPIRED", message: TICKET_EXPIRED_MESSAGE } });
    const terms: TicketTerms = { payee: req.payee, amount: req.amount, startTime: req.startTime, expiry: req.expiry, ...(req.periodSeconds !== undefined ? { periodSeconds: req.periodSeconds } : {}) };
    // Other tickets may have been approved, or the limit revoked, since this card was made.
    const found = await this.#budgetFor(ctx, terms, req.budgetId);
    if (!("budget" in found)) {
      const why = "why" in found ? found.why : "This browser has no spend limit for it any more.";
      return this.#finish(requestId, "failed", {
        error: { code: "INVALID_STATE", message: `${why} Nothing was signed. Ask the assistant to schedule it again; it will ask MetaMask for this payment on its own.` },
      });
    }
    const budget = found.budget;
    const manager = getAddress(budget.delegationManager) as Address;
    let signed: SignedTicket;
    let chain: readonly DecodedDelegation[];
    try {
      signed = await this.#issueTicket!(ctx.account, ctx.chainId, budget.context, ticketCaveats(this.#framework, terms), manager);
      chain = decodeContext(signed.context).delegations;
    } catch {
      return this.#finish(requestId, "failed", { error: { code: "INVALID_STATE", message: TICKET_NOT_SIGNED_MESSAGE } });
    }
    // Described as a periodic permission (a one-off one: one period from start to end), as the claim page and Pay now read it.
    const permission: GrantedPermissionInfo = {
      permissionId: signed.hash,
      chainId: ctx.chainId,
      account: ctx.account,
      delegate: ANY_DELEGATE,
      delegationManager: manager,
      context: signed.context,
      delegations: chain,
      kind: "periodic",
      asset: req.asset,
      amount: req.amount,
      periodSeconds: req.periodSeconds ?? req.expiry - req.startTime,
      amountPerSecond: null,
      startTime: req.startTime,
      expiry: req.expiry,
      payees: [req.payee],
      unreadRules: [],
    };
    const rec = this.#record(requestId);
    const link = ticketFromPermission(permission, rec.view.title);
    const result: WalletRequestResult = { permission, ticket: { budgetId: budget.delegationHash, ticketId: signed.hash }, ...(link ? { claimLink: claimUrl(this.#claimBaseUrl, link) } : {}) };
    const details = link ? rec.view.details : [...rec.view.details, { label: "Claim link", value: "The app could not make a claim link for this payment. You can still pay it with Pay now in Activity." }];
    return this.#finish(requestId, "done", result, details);
  }

  async #sendWatch(requestId: string, token: { readonly address: Address; readonly symbol: string; readonly decimals: number }): Promise<WalletRequestView> {
    this.#finish(requestId, "in_wallet");
    let added: unknown;
    try {
      added = await this.#provider.request({
        method: "wallet_watchAsset",
        params: { type: "ERC20", options: { address: token.address, symbol: token.symbol, decimals: token.decimals } },
      });
    } catch (err) {
      return this.#walletFailed(requestId, err, WATCH_UNREADABLE_MESSAGE);
    }
    if (added === true) return this.#finish(requestId, "done", {});
    return this.#finish(requestId, "rejected", { error: toErrorInfo(fromProviderError({ code: 4001 })) });
  }

  /** A wallet error after the user pressed the button: declined -> rejected, anything else -> failed. Never raw text. */
  #walletFailed(requestId: string, err: unknown, unreadable: string): WalletRequestView {
    const e = walletFailure(err, unreadable);
    const message = (this.#record(requestId).view.walletName !== undefined ? OTHER_WALLET_BATCH_MESSAGES : BATCH_MESSAGES)[e.code] ?? e.message;
    const error: ErrorInfo = { code: e.code, message };
    return this.#finish(requestId, e.code === "USER_REJECTED" ? "rejected" : "failed", { ...this.#record(requestId).view.result, error });
  }

  /* ---------------------------------------------------------------- building blocks */

  /** After the draft: MetaMask's features need MetaMask; a batch needs a wallet that says it can send one. */
  async #assertWalletCan(feature: AutomationFeature, ctx: Ctx): Promise<void> {
    if (ctx.wallet.metaMask) return;
    if (METAMASK_ONLY.has(feature)) throw new AccessLayerError("UNSUPPORTED_ACTION", metaMaskOnlyMessage(ctx.wallet));
    if (!BATCHED.has(feature)) return;
    const support = this.#wallet.sendCalls && this.#wallet.getAtomicBatchSupport ? await this.#wallet.getAtomicBatchSupport(ctx.account, ctx.chainId).catch(() => "none" as const) : "none";
    if (support === "none") throw new AccessLayerError("BATCH_NOT_SUPPORTED", NO_BATCHES_MESSAGE.replace(", so nothing was sent.", ", so nothing was prepared."));
  }

  async #walletContext(from: "agent" | "user"): Promise<Ctx> {
    const wallet = this.#identity();
    const account = await this.#read(() => this.#wallet.getAccount());
    if (!account) throw new AccessLayerError("WALLET_NOT_CONNECTED", NOT_CONNECTED_MESSAGE);
    const chainId = await this.#read(() => this.#wallet.getChainId());
    if (chainId !== this.#network.chainId) {
      throw new AccessLayerError(
        "WRONG_NETWORK",
        forWallet(`MetaMask is on another network than the app (${this.#network.name}), so nothing was prepared or sent. Switch MetaMask to ${this.#network.name}, then try again.`, wallet),
      );
    }
    return { account: getAddress(account), chainId, nowMs: this.#now(), from, wallet };
  }

  /** A wallet read; its errors become plain messages (never the wallet's own text). */
  async #read<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw fromProviderError(err);
    }
  }

  async #support(chainId: number): Promise<Support> {
    return supportedPermissionTypes(this.#provider, chainId);
  }

  /** ETH, or a token on the trusted list. Anything else is refused for automations. */
  #asset(token: string | undefined): AutomationAsset {
    const t = (token ?? "ETH").trim();
    if (/^eth$/i.test(t) || t.toLowerCase() === this.#network.currencySymbol.toLowerCase()) return NATIVE_ASSET;
    const r = this.#tokens.resolve(t);
    if (r.status === "listed") return { kind: "erc20", token: getAddress(r.token.address), symbol: r.token.symbol, decimals: r.token.decimals };
    throw new AccessLayerError("INVALID_ARGUMENTS", ONLY_LISTED_MESSAGE);
  }

  /** A recipient, key or backup address: an exact contact name or a 0x address. Unknown names become questions. */
  #party(value: string, role: string): Party {
    // An address the model does not have in full ("0x...Meera"): it gives the recipient again as the user wrote it (#554).
    if (/^0x/i.test(value.trim()) && /\.\.\.|…/.test(value)) {
      // error-message-ok: model-facing; the model gives the recipient again
      throw new AccessLayerError("INVALID_ARGUMENTS", `The ${role} "${value}" is not a full address, so nothing was prepared. Give it as the user wrote it: a saved contact's name, or a full 0x address they typed.`);
    }
    const r = this.#addressBook.resolve(value);
    switch (r.status) {
      case "resolved": {
        const address = getAddress(r.address);
        if (/^0x0{40}$/i.test(address)) {
          throw new AccessLayerError("INVALID_ARGUMENTS", `The ${role} is the zero address, which nobody owns, so nothing was prepared. Check the address, then ask again.`);
        }
        return r.source === "address_book" && r.name ? { address, name: r.name } : { address };
      }
      case "invalid_address":
        throw new Clarify([`The ${role} "${r.value}" is not a valid address. Ask the user to check it and give the exact 0x address.`]);
      case "ambiguous_name":
        throw new Clarify([`Several contacts are called "${r.name}". Ask the user which one they mean, or for the exact 0x address of the ${role}.`]);
      case "unknown_name":
        throw new Clarify([`"${r.name}" is not a contact in the address book. Ask the user for the exact 0x address of the ${role}, or to save this contact first.`]);
    }
  }

  /** Several parties; every unknown name is asked about at once. */
  #parties(values: readonly string[], role: string): Party[] {
    const out: Party[] = [];
    const questions: string[] = [];
    for (const v of values) {
      try {
        out.push(this.#party(v, role));
      } catch (err) {
        if (!(err instanceof Clarify)) throw err;
        questions.push(...err.questions);
      }
    }
    if (questions.length > 0) throw new Clarify(questions);
    return out;
  }

  /** This app's own key: it holds every permission the app asks for. */
  async #delegate(ctx: Ctx): Promise<Delegate> {
    let address: Address;
    try {
      address = getAddress(await this.#appKey(ctx.account, ctx.chainId));
    } catch {
      throw new AccessLayerError("INTERNAL", APP_KEY_UNAVAILABLE_MESSAGE);
    }
    return { address, isAppKey: true, text: APP_KEY_TEXT };
  }

  /** Start (default now) and end of a permission, checked against each other. */
  #window(startDate: string | undefined, endDate: string, ctx: Ctx): { start: number; expiry: number } {
    const start = startDate !== undefined ? parseUserDate(startDate, ctx.nowMs) : startNow(ctx.nowMs);
    const expiry = parseUserDate(endDate, ctx.nowMs);
    if (expiry <= start) {
      throw new AccessLayerError(
        "INVALID_ARGUMENTS",
        `The end (${formatExactDate(expiry)}) is not after the start (${formatExactDate(start)}), so nothing was prepared. Give a later end date, then ask again.`,
      );
    }
    return { start, expiry };
  }

  #specBase(ctx: Ctx, delegate: Delegate, asset: AutomationAsset, start: number, expiry: number, payees: readonly Party[], title: string) {
    return {
      chainId: ctx.chainId,
      delegate: delegate.address,
      asset,
      startTime: start,
      expiry,
      payees: payees.map((p) => p.address),
      // Shown on MetaMask's screen; written by code from the card's title, never by the model.
      justification: `ETHPS: ${title}.`.slice(0, 200),
    } as const;
  }

  /** The common end of every permission proposal: MetaMask's checks, the smart-account hint, the draft. */
  async #permissionDraft(ctx: Ctx, plan: PermissionPlan): Promise<Draft> {
    const problems = validatePermissionSpec(plan.spec, Math.floor(ctx.nowMs / 1000));
    if (problems.length > 0) throw new AccessLayerError("INVALID_ARGUMENTS", `MetaMask cannot be asked for this as it stands, so nothing was prepared. ${problems.join(" ")}`, problems);
    const type = permissionTypeOf(plan.spec);
    const support = plan.support ?? (await this.#support(ctx.chainId));
    if (support.answered && !support.types.includes(type)) {
      throw new AccessLayerError(
        "PERMISSION_TYPE_NOT_OFFERED",
        `MetaMask does not offer ${TYPE_WORDS[type]} on ${this.#network.name}, so nothing was prepared. Update MetaMask to the latest version, then ask again.`,
      );
    }
    // The card reads the account live and offers the upgrade itself; this only picks what the model is told.
    const code = await this.#wallet.getCode(ctx.account).catch(() => null);
    const needsSmartAccount = code !== null && classifyAccount(code, this.#framework).kind === "plain";
    return {
      feature: plan.feature,
      title: plan.title,
      summary: plan.summary,
      worstCase: plan.worstCase,
      details: plan.details,
      request: { method: "wallet_requestExecutionPermissions", permission: plan.spec },
      delegateIsAppKey: plan.delegateIsAppKey,
      ...(plan.payments ? { payments: plan.payments } : {}),
      ...(needsSmartAccount ? { needsSmartAccount: true as const } : {}),
    };
  }

  /** DelegationManager.disableDelegation for a permission the connected account granted. */
  #disableCall(info: GrantedPermissionInfo, account: Address): BatchCall {
    if (!sameAddress(info.delegationManager, this.#framework.delegationManager)) {
      throw new AccessLayerError(
        "UNSUPPORTED_ACTION",
        "This permission uses a contract the app does not know, so it cannot be turned off from here and nothing was prepared. Turn it off on MetaMask's permissions page instead.",
      );
    }
    const leaf = info.delegations[0];
    if (!leaf || !sameAddress(leaf.delegator, account)) {
      throw new AccessLayerError(
        "UNSUPPORTED_ACTION",
        "Only the account that granted this permission can turn it off, and that is not the connected account, so nothing was prepared. Switch to that account in MetaMask, then ask again.",
      );
    }
    return disableDelegationCall(getAddress(this.#framework.delegationManager), leaf);
  }

  /** A token of an approval to remove: a listed symbol or any 0x token address. */
  #approvalToken(value: string): { token: Address; symbol: string | null } {
    const r = this.#tokens.resolve(value);
    if (r.status === "listed") return { token: getAddress(r.token.address), symbol: r.token.symbol };
    if (r.status === "unlisted_address") return { token: getAddress(r.address), symbol: null };
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      "A token in the approvals to remove is neither on the app's trusted list nor a valid 0x address, so nothing was prepared. Use the token addresses from the approvals list, then ask again.",
    );
  }


  async #tokenBalance(token: Address, account: Address): Promise<bigint> {
    const out = await this.#read(() => this.#wallet.call({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] }) }));
    try {
      return decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data: out });
    } catch {
      throw new AccessLayerError(
        "TOKEN_CONTRACT_INVALID",
        "The token's balance could not be read, so nothing was prepared. Try again; if it keeps happening, the token contract does not work on this network.",
      );
    }
  }

  /* ---------------------------------------------------------------- records */

  #record(requestId: string): RequestRecord {
    const rec = typeof requestId === "string" ? this.#records.get(requestId) : undefined;
    if (!rec) throw new AccessLayerError("PROPOSAL_NOT_FOUND", NOT_FOUND_MESSAGE);
    return rec;
  }

  #add(draft: Draft, ctx: Ctx, note: string, state: "waiting_for_user" | "in_wallet"): WalletRequestView {
    const now = this.#now();
    const view: WalletRequestView = {
      requestId: newRequestId(),
      feature: draft.feature,
      state,
      title: forWallet(draft.title, ctx.wallet),
      summary: forWallet(draft.summary, ctx.wallet),
      worstCase: forWallet(draft.worstCase, ctx.wallet),
      details: draft.details.map((d) => ({ ...d, value: forWallet(d.value, ctx.wallet) })),
      request: draft.request,
      ...(ctx.wallet.metaMask ? {} : { walletName: ctx.wallet.name }),
      ...(note !== "" ? { untrustedAgentNote: note } : {}),
      ...(draft.payments?.length ? { checks: draft.payments.flatMap((p) => p.checks), confirmations: draft.payments.flatMap((p) => p.confirmations) } : {}),
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.#ttlMs,
    };
    this.#records.set(view.requestId, {
      view,
      account: ctx.account,
      chainId: ctx.chainId,
      ...(draft.delegateIsAppKey !== undefined ? { delegateIsAppKey: draft.delegateIsAppKey } : {}),
      ...(draft.swapDeadline !== undefined ? { swapDeadline: draft.swapDeadline } : {}),
      ...(draft.payments?.length ? { payments: draft.payments } : {}),
      expiresAt: view.expiresAt as number,
    });
    this.#prune();
    this.#changed();
    return view;
  }

  /** Moves a request to `state`; `result` and `details` replace the old ones when given. */
  #finish(requestId: string, state: WalletRequestState, result?: WalletRequestResult, details?: readonly DetailRow[]): WalletRequestView {
    const rec = this.#record(requestId);
    const name = rec.view.walletName;
    if (name !== undefined && result?.error) result = { ...result, error: { ...result.error, message: forWallet(result.error.message, { name, metaMask: false }) } };
    const view: WalletRequestView = {
      ...rec.view,
      state,
      updatedAt: this.#now(),
      ...(result !== undefined ? { result } : {}),
      ...(details !== undefined ? { details } : {}),
    };
    this.#records.set(requestId, { ...rec, view });
    this.#changed();
    return view;
  }

  /** Keeps the newest requests; the oldest finished ones go first. */
  #prune(): void {
    if (this.#records.size <= MAX_STORED_REQUESTS) return;
    const nowS = Math.floor(this.#now() / 1000);
    const finished = [...this.#records.values()]
      .filter((r) => !["waiting_for_user", "in_wallet"].includes(r.view.state))
      .filter((r) => !(r.view.result?.ticket && !r.view.result.ticket.cancelled && (r.view.result.permission?.expiry ?? 0) > nowS))
      .sort((a, b) => a.view.createdAt - b.view.createdAt);
    for (const r of finished.slice(0, this.#records.size - MAX_STORED_REQUESTS)) this.#records.delete(r.view.requestId);
  }

  #changed(): void {
    if (this.#store) {
      try {
        this.#store.save(toJson({ v: 1, records: [...this.#records.values()] }));
      } catch {
        // Storage full or blocked: the requests last until the page reloads.
      }
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  /** Loads saved requests. A corrupt store is ignored; a request MetaMask had when the page closed is marked interrupted. */
  #load(): void {
    let raw: string | null = null;
    try {
      raw = this.#store?.load() ?? null;
    } catch {
      return;
    }
    if (!raw) return;
    let saved: unknown;
    try {
      saved = fromJson(raw);
    } catch {
      return;
    }
    const list = isObject(saved) && Array.isArray(saved.records) ? saved.records : [];
    for (const item of list) {
      const rec = readRecord(item);
      if (!rec) continue;
      const lost = rec.view.state === "in_wallet" && !(rec.view.request.method === "wallet_sendCalls" && rec.view.result?.batchId !== undefined);
      const waiting = rec.view.state === "waiting_for_user";
      const view: WalletRequestView = lost
        ? { ...rec.view, state: "failed", result: { ...rec.view.result, error: { code: "INTERRUPTED", message: INTERRUPTED_MESSAGE } } }
        : waiting
          ? { ...rec.view, state: "dismissed", result: { error: { code: "PROPOSAL_EXPIRED", message: RELOADED_MESSAGE } } }
          : rec.view;
      this.#records.set(view.requestId, { ...rec, view });
    }
  }
}

/* ---------------------------------------------------------------- helpers */

/** Why a scheduled payment is not a ticket under the user's spend limit (tickets.ts TicketMisfit). */
const MISFIT_TEXT: Readonly<Record<TicketMisfit, string>> = {
  not_eth: "Your spend limit is for a token, and only ETH payments can use a spend limit so far.",
  not_a_payee: "This recipient is not one of your spend limit's recipients.",
  starts_before: "This payment is due before your spend limit starts.",
  ends_after: "Your spend limit ends before this payment's time to pay it ends.",
  over_period_amount: "This payment is more than your spend limit allows in one period.",
  adds_up_over: "Paid this often, it adds up to more than your spend limit allows in one period.",
  over_promised: "Together with the scheduled payments already inside your spend limit, this one would go past what it allows in a period.",
};

/** The result without its claim link: a cancelled ticket's link is not offered again. */
function withoutClaimLink(r: WalletRequestResult | undefined): WalletRequestResult {
  return Object.fromEntries(Object.entries(r ?? {}).filter(([k]) => k !== "claimLink")) as WalletRequestResult;
}

/** "Up to 0.01 ETH every week to 0x…, until …". */
function budgetText(g: Grant, asset: AutomationAsset): string {
  const every = everyText(g.periodSeconds) ?? formatDuration(g.periodSeconds);
  return `Up to ${amountText(g.periodAmount, asset)} every ${every} to ${g.payees.join(", ")}, until ${formatExactDate(g.expiry)}`;
}

function paymentArgs(recipient: string, amount: string, asset: AutomationAsset): PaymentArgs {
  return asset.kind === "erc20" ? { recipient, amount, token: asset.symbol } : { recipient, amount };
}

interface AmountOrDollars {
  readonly amount?: string | undefined;
  readonly amountUsd?: string | undefined;
}

/** `amount` in the asset's smallest unit; undefined for `amountUsd`, which the checks convert to ETH (#checked). */
function fixedAmount(a: AmountOrDollars, asset: AutomationAsset): bigint | undefined {
  if (a.amount !== undefined && a.amountUsd !== undefined) {
    throw new AccessLayerError("INVALID_ARGUMENTS", "Give amount or amountUsd, not both, so nothing was prepared. For dollars give only amountUsd.");
  }
  if (a.amountUsd === undefined) {
    // error-message-ok: model-facing; the model gives the amount again
    if (a.amount === undefined) throw new AccessLayerError("INVALID_ARGUMENTS", "No amount was given, so nothing was prepared. Give the amount as the user wrote it, with its unit: the number followed by ETH or the token's symbol, or a dollar sign before it.");
    // error-message-ok: a label; toUnits writes the full message around it
    return toUnits(a.amount, asset, "The amount");
  }
  if (asset.kind !== "native") throw new AccessLayerError("INVALID_ARGUMENTS", "Dollars (amountUsd) are paid in ETH only, so nothing was prepared. Omit token, or give the amount in the token.");
  return undefined;
}

/** The payment as the checks read it: its amount, or its dollar amount (paid in ETH). */
function amountArgs(recipient: string, a: AmountOrDollars, asset: AutomationAsset): PaymentArgs {
  return a.amountUsd !== undefined ? { recipient, amountUsd: a.amountUsd } : paymentArgs(recipient, a.amount ?? "", asset);
}

/** The card's row for a dollar amount: the price it was converted at. The permission is then for that much ETH. */
function dollarRows(p: CheckedPayment): DetailRow[] {
  const c = p.conversion;
  if (!c) return [];
  const rate = formatRate({ answer: BigInt(c.answer), decimals: c.decimals });
  return [
    {
      label: "Dollar amount",
      value: `$${formatUsdCents(BigInt(c.usdCents))} converted to ${amountText(p.amount, NATIVE_ASSET)} at 1 ETH = $${rate} (${c.label}), rounded up. The amount stays this much ETH: it does not follow the price later.`,
    },
  ];
}

function parseArgs<T>(schema: z.ZodType<T>, args: unknown): T {
  const r = schema.safeParse(args);
  if (!r.success) {
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      // error-message-ok: model-facing tool argument error
      "Tool arguments do not match the schema.",
      r.error.issues.map((i) => argumentIssue(i)),
    );
  }
  return r.data;
}

/** "wr_" and 16 random hex characters. */
function newRequestId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `wr_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A decimal amount in whole units to the asset's smallest unit. Zero only where allowed. */
function toUnits(text: string, asset: AutomationAsset, what: string, allowZero = false): bigint {
  const m = AMOUNT.exec(text);
  if (!m) throw new AccessLayerError("INVALID_ARGUMENTS", `${what} must be a plain number such as 0.05, so nothing was prepared. Ask again with the amount in ${asset.symbol}.`);
  const whole = m[1] as string;
  const fraction = (m[2] ?? "").slice(1).replace(/0+$/, "");
  if (fraction.length > asset.decimals) {
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      `${what} has more decimal places than ${asset.symbol} allows (${asset.decimals}), so nothing was prepared. Ask again with at most ${asset.decimals} decimal places.`,
    );
  }
  const value = BigInt(whole) * 10n ** BigInt(asset.decimals) + BigInt(fraction.padEnd(asset.decimals, "0") || "0");
  if (value > UINT256_MAX) throw new AccessLayerError("INVALID_ARGUMENTS", `${what} is far too large, so nothing was prepared. Check the amount, then ask again.`);
  if (value === 0n && !allowZero) throw new AccessLayerError("INVALID_ARGUMENTS", `${what} must be more than 0, so nothing was prepared. Ask again with a larger amount.`);
  return value;
}

function amountText(amount: bigint, asset: AutomationAsset): string {
  return `${formatUnits(amount, asset.decimals)} ${asset.symbol}`;
}

/** A card title's date: the exact date without the "(your local time)" note. */
function dateTitle(unixSeconds: number): string {
  return formatExactDate(unixSeconds).replace(/ \(your local time\)$/, "");
}

/** Short name for titles: the contact's name, or the address shortened (details show it in full). */
function who(p: Party): string {
  return p.name ?? `${p.address.slice(0, 6)}…${p.address.slice(-4)}`;
}

/** Full form for sentences and rows: "riya (0x...)" or the address. */
function full(p: Party): string {
  return p.name ? `${p.name} (${p.address})` : p.address;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The rows that say who pays a permission and how, and who pays the network fee (#471): never the user's
 * wallet. Claim sends from the claimer's own wallet; Pay now from the app's own key.
 */
function payRows(to: Party, once = "Once MetaMask grants this"): DetailRow[] {
  return [
    {
      label: "Who pays it",
      value: `${once}, send the claim link from this card. Anyone with it can press Claim when a payment is due; the money goes only to ${full(to)}. You can also press Pay now in Activity.`,
    },
    {
      label: "Network fee",
      value:
        "Not paid from your wallet and not counted in the amount. Whoever presses Claim pays it from their own wallet; Pay now pays it from the app's own key, which needs a little ETH (top it up on the permissions page). Your wallet only needs to hold the amount when each payment is due.",
    },
  ];
}

function stepRows(labels: readonly string[]): DetailRow[] {
  return labels.map((value, i) => ({ label: `Step ${i + 1}`, value }));
}

function revokeLabel(a: LiveApproval): string {
  const spender = a.spenderName ? `${a.spenderName} (${a.spender})` : a.spender;
  return `Set the approval of ${a.symbol ?? `token ${a.token}`} for ${spender} back to 0`;
}

/** A recipients list names each address once. */
function distinct(parties: readonly Party[]): Party[] {
  const seen = new Set<string>();
  for (const p of parties) {
    const key = p.address.toLowerCase();
    if (seen.has(key)) {
      throw new AccessLayerError("INVALID_ARGUMENTS", `${p.name ?? p.address} is listed twice, so nothing was prepared. Name each recipient once, then ask again.`);
    }
    seen.add(key);
  }
  return [...parties];
}

function distinctApprovals(list: readonly LiveApproval[]): LiveApproval[] {
  const seen = new Set<string>();
  return list.filter((a) => {
    const key = `${a.token.toLowerCase()}|${a.spender.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A spender to remove an approval for: a 0x address only (approvals name contracts, not contacts). */
function spenderAddress(value: string): Address {
  const address = checksumOrNull(value.trim());
  if (!address) {
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      "A spender in the approvals to remove is not a valid 0x address, so nothing was prepared. Use the spender addresses from the approvals list, then ask again.",
    );
  }
  return address;
}


/** What the account's code says: "0x" plain, 0xef0100 + address an EIP-7702 delegation, anything else a contract. */
function classifyAccount(code: Hex, framework: DelegationFrameworkConfig): { kind: AccountKind; delegatedTo?: Address } {
  if (!code || /^0x0*$/i.test(code)) return { kind: "plain" };
  const m = /^0xef0100([0-9a-fA-F]{40})$/i.exec(code);
  if (m) {
    const delegatedTo = getAddress(`0x${m[1] as string}`);
    return { kind: sameAddress(delegatedTo, framework.statelessDelegator) ? "metamask_smart_account" : "other_eip7702", delegatedTo };
  }
  return { kind: "contract" };
}

/** Title and rows for a permission, from what the app read out of the signed delegation. */
function describePermission(info: GrantedPermissionInfo, delegateIsAppKey: boolean, hasClaimLink: boolean): { title: string; details: DetailRow[] } {
  const asset = info.asset.kind === "unknown" ? null : info.asset;
  const amt = asset && info.amount !== null ? amountText(info.amount, asset) : "an amount the app could not read";
  const to = info.payees.length === 0 ? "any address" : info.payees.join(", ");
  const toShort = info.payees.length === 0 ? "any address" : info.payees.map((p) => `${p.slice(0, 6)}…${p.slice(-4)}`).join(", ");
  const period = info.periodSeconds;
  const every = period === null ? "period" : (everyText(period) ?? formatDuration(period));
  // One period from start to end: a payment once (M1), not a repeating one.
  const span = info.startTime !== null && info.expiry !== null ? info.expiry - info.startTime : null;
  const once = info.kind === "periodic" && period !== null && span !== null && span <= period;
  const count = info.kind === "periodic" && period !== null && span !== null ? Math.ceil(span / period) : null;
  let title: string;
  switch (info.kind) {
    case "periodic":
      title = once ? `Pay ${amt} once to ${toShort}` : `Up to ${amt} every ${every} to ${toShort}`;
      break;
    case "stream":
      title = `Stream of up to ${amt} to ${toShort}`;
      break;
    case "allowance":
      title = `Budget of ${amt} to ${toShort}`;
      break;
    default:
      title = "A permission the app could not read";
  }
  const details: DetailRow[] = [];
  if (once) details.push({ label: "Amount", value: `${amt}, once` });
  else if (info.kind === "periodic") {
    details.push({ label: "Amount", value: `Up to ${amt} every ${every}` });
    if (count !== null && asset && info.amount !== null) {
      details.push({ label: "Most in total", value: `${amountText(info.amount * BigInt(count), asset)} (${count} payment${count === 1 ? "" : "s"})` });
    }
  } else if (info.kind === "stream") {
    details.push({ label: "Total", value: amt });
    if (asset && info.amountPerSecond !== null) details.push({ label: "Released", value: `About ${amountText(info.amountPerSecond * BigInt(DAY), asset)} a day` });
  } else if (info.kind === "allowance") details.push({ label: "Budget", value: `${amt} in total` });
  details.push({ label: "Recipients", value: to });
  if (info.startTime !== null) details.push({ label: once ? "Can be paid from" : "Starts", value: formatExactDate(info.startTime) });
  details.push({
    label: "Ends",
    value: info.expiry === null ? "No end date the app could read" : once && span !== null ? `${formatExactDate(info.expiry)} (${formatDuration(span)} to pay it)` : formatExactDate(info.expiry),
  });
  const user = delegateIsAppKey ? "This app's own key" : info.delegate;
  details.push({ label: "Who can use it", value: hasClaimLink ? `${user} (Pay now), and anyone with the claim link` : user });
  if (info.unreadRules.length > 0) {
    details.push({ label: "Rules not read", value: `${info.unreadRules.length} rule${info.unreadRules.length === 1 ? "" : "s"} of this permission could not be read by the app.` });
  }
  return { title, details };
}

/** A wallet error after a click: the user declined, a known provider error, or an answer the app cannot read. */
function walletFailure(err: unknown, unreadable: string): AccessLayerError {
  if (err instanceof AccessLayerError) return err;
  const code = providerCode(err);
  if (code !== undefined) return fromProviderError(err);
  const mapped = fromProviderError(err);
  return mapped.code === "USER_REJECTED" ? mapped : new AccessLayerError("RPC_ERROR", unreadable);
}

function providerCode(err: unknown): number | string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as { code: unknown }).code;
  return typeof code === "number" || code === "ACTION_REJECTED" ? code : undefined;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const STATES: readonly WalletRequestState[] = ["waiting_for_user", "in_wallet", "done", "rejected", "failed", "dismissed"];
const METHODS: readonly string[] = ["wallet_requestExecutionPermissions", "wallet_sendCalls", "wallet_watchAsset", "app_key_ticket"];

/** A saved request, if it has the shape this code wrote. Storage is not trusted to be well-formed. */
function readRecord(item: unknown): RequestRecord | null {
  if (!isObject(item) || !isObject(item.view) || !isObject(item.view.request)) return null;
  const v = item.view;
  const request = item.view.request;
  const ok =
    typeof v.requestId === "string" &&
    REQUEST_ID.test(v.requestId) &&
    typeof v.feature === "string" &&
    STATES.includes(v.state as WalletRequestState) &&
    typeof v.title === "string" &&
    typeof v.summary === "string" &&
    typeof v.worstCase === "string" &&
    Array.isArray(v.details) &&
    typeof v.createdAt === "number" &&
    typeof v.updatedAt === "number" &&
    METHODS.includes(request.method as string) &&
    typeof item.account === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(item.account) &&
    typeof item.chainId === "number";
  return ok ? (item as unknown as RequestRecord) : null;
}

/** Rejects when `promise` has not settled after `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** bigint-safe JSON (like apps/demo-web/automation.ts). */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, x: unknown) => (typeof x === "bigint" ? { $big: x.toString() } : x));
}

function fromJson(text: string): unknown {
  return JSON.parse(text, (_k, x: unknown) => (isObject(x) && typeof x.$big === "string" && /^-?[0-9]+$/.test(x.$big) ? BigInt(x.$big) : x));
}
