/**
 * Builds the access controller's parts and connects them (#139: moved out of AccessController's
 * constructor). The controller keeps only what it uses itself; every part gets exactly the
 * dependencies it names in its options.
 */
import type { SpendingPolicy } from "../permissions/policy.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import { PRICE_FEEDS } from "../../shared/config/price-feeds.js";
import { ENS_REGISTRIES } from "../../shared/config/ens.js";
import { TokenRegistry } from "../permissions/token-registry.js";
import { AccountReader } from "../reads/account-reader.js";
import { ACTIVE_STATES, MemoryProposalStore } from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import { ProposalRules } from "./rules.js";
import { KnownAddresses } from "./known-addresses.js";
import type { AccessControllerOptions, BatchRecord } from "./types.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { TransferChecks } from "./proposal-checks/transfer-checks.js";
import { SwapChecks } from "./proposal-checks/swap-checks.js";
import { FinalChecks } from "./proposal-checks/final-checks.js";
import { ReceiptTracker } from "./tracking.js";
import { ProposalSending } from "./sending.js";
import { paidInTurn, Proposals } from "./proposals.js";
import { BatchFlow } from "./batches.js";
import { AutomaticPayments } from "./automatic.js";
import { Reads } from "./reads.js";
import { RejectionPause } from "./pause.js";
import { RevokeProposals } from "./revoke-proposals.js";
import { MemorySpendStore, SpendLedger } from "../permissions/budgets.js";
import { BudgetGuard } from "./budget-guard.js";

/** The parts the controller hands its calls to. */
export interface ControllerParts {
  readonly reader: AccountReader;
  /** Addresses the user deals with, for the address-poisoning check (known-addresses.ts). */
  readonly known: KnownAddresses;
  /** The only reader and writer of proposal records (ledger.ts). */
  readonly ledger: ProposalLedger;
  /** Rules about one stored proposal that review, approval and sending apply (rules.ts). */
  readonly rules: ProposalRules;
  /** Checks for a proposed ETH or token transfer (proposal-checks/transfer-checks.ts). */
  readonly transferChecks: TransferChecks;
  /** Receipts, status and recovery after sending (tracking.ts). */
  readonly tracking: ReceiptTracker;
  /** Approving and sending one proposal (sending.ts). */
  readonly sending: ProposalSending;
  /** The rejection pause on new proposals from the agent (pause.ts). */
  readonly pause: RejectionPause;
  /** Check, propose, cancel (proposals.ts). */
  readonly proposals: Proposals;
  /** Proposals that take back a token permission (revoke-proposals.ts). */
  readonly revokes: RevokeProposals;
  /** Payments sent together as one batch (batches.ts). */
  readonly batchFlow: BatchFlow;
  /** Payments made without a click, under the user's permission (automatic.ts). */
  readonly automaticPayments: AutomaticPayments;
  /** Read-only views: wallet, network, balances, reviews, recent activity (reads.ts). */
  readonly reads: Reads;
  /** The daily and weekly spending budgets (budget-guard.ts, #108). */
  readonly budget: BudgetGuard;
}

/**
 * `policy` is read on every use: the user can change the assistant's limit while the app runs.
 * `now` is the controller's clock, already defaulted.
 */
export function wireParts(options: AccessControllerOptions, shared: { readonly policy: () => SpendingPolicy; readonly now: () => number }): ControllerParts {
  const policy = shared.policy;
  const now = shared.now;
  const wallet = options.wallet;
  const network = options.network;
  const addressBook = options.addressBook;
  const currentUserRequest = options.currentUserRequest;
  const judge = options.judge;
  const judgeMany = options.judgeMany;
  const intent = options.intentLayer;
  const automation = options.automation;
  const tokens = options.tokens ?? new TokenRegistry([]);
  const uniswap = options.uniswap ? Object.freeze({ ...options.uniswap, feeTiers: Object.freeze([...options.uniswap.feeTiers]) }) : undefined;
  const priceFeed = options.priceFeed === null ? undefined : (options.priceFeed ?? PRICE_FEEDS[options.network.key]);
  const ens = options.ens === null ? undefined : (options.ens ?? ENS_REGISTRIES[options.network.key]);
  const ttl = options.proposalTtlMs ?? 10 * 60_000;
  const rejectionLimit = checkedRejectionLimit(options.rejectionLimit);
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const inFlight = new Set<string>();
  /** Batches live in memory only: after a reload their payments are stopped by `recoverInterrupted`. */
  const batches = new Map<string, BatchRecord>();

  // Some parts call parts that are made after them. Those calls go through closures and only run
  // once every part exists.
  /* eslint-disable prefer-const -- assigned once below, read only from closures made before */
  let reviews: ReviewBuilder;
  let tracking: ReceiptTracker;
  let automaticPayments: AutomaticPayments;
  let batchFlow: BatchFlow;
  let reads: Reads;
  /* eslint-enable prefer-const */

  const readWallet = options.checkedReads ?? wallet;
  const reader = new AccountReader({ wallet: readWallet, network, addressBook, tokens });
  const budget = new BudgetGuard({ policy, spends: new SpendLedger(options.spendStore ?? new MemorySpendStore(), now), tokens, now });
  const ledger = new ProposalLedger({
    store: options.store ?? new MemoryProposalStore(),
    chainId: network.chainId,
    tokens,
    review: (record) => reviews.toReview(record),
    now,
    newId,
    audit: options.audit ?? (() => undefined),
    onStateChange: (record) => budget.settle(record),
  });
  const rules = new ProposalRules({ tokens, uniswap, addressBook, ledger });
  const known = new KnownAddresses({ addressBook, ledger, listed: (token) => rules.listedToken(token) !== undefined });
  reviews = new ReviewBuilder({ network, tokens, rules, now });
  const chainReads = new ChainReads({
    network,
    now,
    policy,
    priceFeed,
    ens,
    reader,
    tokens,
    wallet: readWallet,
    unminedTransfers: (...args) => tracking.unminedTransfers(...args),
    activeTransfers: () => ledger.values().filter((r) => ACTIVE_STATES.includes(r.state)),
  });
  // One user message backs one whole-balance payment (intent/layer/whole-balance.ts): a card made from it, in any state
  // but refused by the checks, uses it up. Read from the ledger, so it holds after the page reloads.
  const wholeBalanceUsed = (turnId: string) =>
    ledger.values().some((r) => r.state !== "rejected_by_checks" && (r.provenance ?? []).some((f) => f.sources.some((s) => s.kind === "balance" && s.turnId === turnId)));
  // One request pays once (#493): the turn of this chat's newest identical payment or swap that may have paid, so only a
  // later message can ask for it again. Read from the ledger, so it holds after the page reloads.
  const paidIn = (key: string) => paidInTurn(ledger.values(), key, options.currentChat?.());
  const transferChecks = new TransferChecks({ addressBook, known, chainReads, currentUserRequest, intent, judge, judgeMany, network, paidIn, policy, reader, tokens, wallet, wholeBalanceUsed });
  const swapChecks = new SwapChecks({ addressBook, chainReads, intent, judge, judgeMany, network, paidIn, policy, rules, tokens, ttl, uniswap, wallet });
  const sendChecks = new FinalChecks({ addressBook, known, chainReads, network, policy, rules, swapChecks, transferChecks, uniswap });
  tracking = new ReceiptTracker({
    chainId: network.chainId,
    chainReads,
    inFlight,
    ledger,
    now,
    reviews,
    sleep,
    uniswap,
    wallet,
    refreshBatch: (...args) => batchFlow.refreshBatch(...args),
  });
  const sending = new ProposalSending({ budget, chainReads, inFlight, ledger, now, reviews, rules, sendChecks, wallet });
  const pause = new RejectionPause({ ledger, rejectionLimit, now });
  const proposals = new Proposals({
    ...(options.currentChat ? { currentChat: options.currentChat } : {}),
    budget,
    pause,
    automation,
    batches,
    inFlight,
    intent,
    ledger,
    newId,
    now,
    reviews,
    rules,
    swapChecks,
    transferChecks,
    ttl,
    automationDecision: (...args) => automaticPayments.automationDecision(...args),
    createBatch: (...args) => batchFlow.createBatchBy(...args),
    getReview: (...args) => reads.getReview(...args),
  });
  const revokes = new RevokeProposals({ addressBook, chainReads, network, now, pause, policy, proposals, reader, transferChecks, wallet });
  batchFlow = new BatchFlow({
    batches,
    budget,
    chainReads,
    inFlight,
    ledger,
    network,
    newId,
    now,
    policy,
    proposals,
    reviews,
    rules,
    sendChecks,
    sending,
    sleep,
    uniswap,
    wallet,
    trackReceipt: (...args) => tracking.trackReceipt(...args),
    refreshStatus: (...args) => tracking.refreshStatus(...args),
  });
  automaticPayments = new AutomaticPayments({
    sleep,
    addressBook,
    budget,
    automation,
    finalChecks: sendChecks,
    inFlight,
    ledger,
    network,
    now,
    reviews,
    rules,
    tracking,
  });
  reads = new Reads({ addressBook, chainReads, ledger, network, reader, reviews, wallet });
  return { reader, ledger, rules, known, transferChecks, tracking, sending, pause, proposals, revokes, batchFlow, automaticPayments, reads, budget };
}

const DEFAULT_REJECTION_LIMIT = { max: 3, windowMs: 10 * 60_000 } as const;

function checkedRejectionLimit(option: AccessControllerOptions["rejectionLimit"]): { readonly max: number; readonly windowMs: number } | null {
  const limit = option === undefined ? DEFAULT_REJECTION_LIMIT : option;
  if (limit !== null && (!Number.isInteger(limit.max) || limit.max < 1 || !Number.isFinite(limit.windowMs) || limit.windowMs <= 0)) {
    // error-message-ok: developer option check
    throw new AccessLayerError("INVALID_ARGUMENTS", "rejectionLimit needs a whole max of at least 1 and a positive windowMs.");
  }
  return limit === null ? null : Object.freeze({ max: limit.max, windowMs: limit.windowMs });
}
