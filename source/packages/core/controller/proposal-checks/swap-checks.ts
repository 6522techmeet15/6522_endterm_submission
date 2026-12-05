import { formatEther, ZeroAddress } from "ethers";
import { usdCentsToWei } from "../../pricing/eth-usd.js";
import { asksForUsd } from "../../intent/layer/usd.js";
import type { ProposalConversion } from "../proposal-store.js";
import type { Address, TransactionWallet, UnsignedTransaction } from "../../wallet/types.js";
import type { NetworkConfig } from "../../../shared/config/networks.js";
import { INTERNAL_MESSAGE } from "../../../shared/errors/errors.js";
import type { Erc20ApproveIntent } from "../../intent/approve.js";
import {
  assetId,
  normalizeSwapProposal,
  type NormalizedSwap,
  swapMaxIn,
  type SwapAsset,
  type SwapIntent,
} from "../../intent/swap.js";
import type { ClarificationReason, GroundContext, IntentField, IntentLayer, JudgeRequest, SwapGroundOutcome, SwapSide, SwapToGround } from "../../intent/layer.js";
import { amountsInDigits } from "../../intent/number-words.js";
import type { AddressBook } from "../../permissions/address-book.js";
import type { SpendingPolicy } from "../../permissions/policy.js";
import { TokenRegistry, type ListedToken } from "../../permissions/token-registry.js";
import { MAX_SLIPPAGE_BPS, maxAmountIn, minAmountOut } from "../../swap/uniswap.js";
import { buildErc20Approve, buildSwap } from "../../transaction/transaction.js";
import { c, hasFailure, runOnlineChecks, type CheckResult } from "../../validation/checks.js";
import {
  runApproveOfflineChecks,
  runSwapOfflineChecks,
  swapFairPriceCheck,
  swapTokenInChecks,
} from "../../validation/swap-checks.js";
import type { UniswapConfig } from "../../../shared/config/uniswap.js";
import { ProposalRules } from "../rules.js";
import type { Evaluation, EvaluateResult } from "../types.js";
import { PAIRED_ALLOWANCE, PAIRED_SWAP_NOT_TESTED } from "../messages.js";
import { ChainReads } from "./chain-reads.js";
import { PrimedJudges, type JudgeManyPort, type JudgePort } from "./primed-judges.js";
import { amountsAsFractions, amountsWithCommas, conversionCheck, provenanceChecks, readDollars, toConversion, tokenUnit } from "./transfer-checks.js";

export interface SwapChecksOptions {
  readonly addressBook: AddressBook;
  readonly chainReads: ChainReads;
  readonly intent: IntentLayer;
  /** intent-v13's judge, as for transfers. Absent or failing: the user is asked. */
  readonly judge?: JudgePort | undefined;
  /** Several swaps of one step in one judge call (primeJudges), as for transfers. */
  readonly judgeMany?: JudgeManyPort | undefined;
  readonly network: NetworkConfig;
  /** The turn of this chat's newest identical swap that may have been made (GroundContext.paidIn, #493). */
  readonly paidIn?: ((key: string) => string | undefined) | undefined;
  readonly policy: () => SpendingPolicy;
  readonly rules: ProposalRules;
  readonly tokens: TokenRegistry;
  readonly ttl: number;
  readonly uniswap: UniswapConfig | undefined;
  readonly wallet: TransactionWallet;
}

/**
 * Checks a proposed Uniswap swap, and the token approval it may need, before they become proposals
 * (#102): the trusted pool and router, quotes, slippage and the fair-price check against the pool's
 * average. Also the offline swap and approval checks the final checks run again. Never writes a proposal.
 */
export class SwapChecks {
  readonly #addressBook: AddressBook;
  readonly #chainReads: ChainReads;
  readonly #intent: IntentLayer;
  readonly #judges: PrimedJudges;
  readonly #network: NetworkConfig;
  readonly #paidIn: ((key: string) => string | undefined) | undefined;
  readonly #policy: () => SpendingPolicy;
  readonly #rules: ProposalRules;
  readonly #tokens: TokenRegistry;
  readonly #ttl: number;
  readonly #uniswap: UniswapConfig | undefined;
  readonly #wallet: TransactionWallet;

  constructor(options: SwapChecksOptions) {
    this.#addressBook = options.addressBook;
    this.#chainReads = options.chainReads;
    this.#intent = options.intent;
    this.#judges = new PrimedJudges(options.judge, options.judgeMany);
    this.#network = options.network;
    this.#paidIn = options.paidIn;
    this.#policy = options.policy;
    this.#rules = options.rules;
    this.#tokens = options.tokens;
    this.#ttl = options.ttl;
    this.#uniswap = options.uniswap;
    this.#wallet = options.wallet;
  }

  /**
   * Swap counterpart of `#evaluate`. The agent's arguments only pick the tokens and the ETH
   * amount; the quote comes from the trusted Uniswap quoter, the slippage from the policy, the
   * deadline from the proposal's expiry, and the recipient is always the sender. The model's assets and amount are
   * grounded by the intent layer (its judge for proposals); `user`: the Direct form's own values, not grounded.
   */
  async evaluateSwap(
    args: unknown,
    now: number,
    options: { readonly pair?: boolean; readonly purpose?: "check" | "propose"; readonly user?: boolean } = {},
  ): Promise<EvaluateResult> {
    const uniswap = this.#uniswap;
    if (!uniswap) {
      return {
        kind: "invalid",
        error: { code: "UNSUPPORTED_ACTION", message: `Swaps are not available on ${this.#network.name}: the app has no trusted Uniswap set up there, so swaps cannot be made until it is.` },
      };
    }
    // A dollar amount (the agent's only): the ETH paid, converted at the app's own price before anything reads it.
    const dollars = options.user ? { args } : await this.#fromDollars(args);
    if ("error" in dollars) return dollars.error;
    const normalized = this.#normalize(dollars.args, options.user === true);
    if ("error" in normalized) return normalized.error.kind === "clarification" ? this.#withPayChoices(normalized.error, args) : normalized.error;
    // Before any chain read: a swap the user did not ask for costs no quote.
    let grounded: Extract<SwapGroundOutcome, { kind: "intent" }> | undefined;
    if (!options.user) {
      const g = await this.#ground(normalized, options.purpose ?? "check", dollars.usdCents);
      if (g.kind === "invalid") return { kind: "invalid", error: g.details.length ? { code: g.code, message: g.message, details: g.details } : { code: g.code, message: g.message } };
      if (g.kind === "clarification") return this.#withPayChoices({ kind: "clarification", missing: g.missing, questions: g.questions, reasons: g.reasons }, args);
      if (g.kind === "needs_judge") return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
      grounded = g;
    }
    const quoted = await this.#quoteAndCheck(normalized, now, uniswap, options.pair === true);
    const result = dollars.conversion && quoted.kind === "evaluated" ? withConversion(quoted, dollars.conversion) : quoted;
    return grounded && result.kind === "evaluated" ? withGrounding(result, grounded) : result;
  }

  /**
   * `amountUsd` ("swap $50 of ETH for USDC"): read as a transfer's dollar amount is (words, the user's comma, a
   * fraction), then converted to the ETH paid at the price the app reads from its own feed, rounded up to the next wei,
   * never the model's. Only for paying ETH: the card and the price check before sending read the ETH paid.
   */
  async #fromDollars(
    args: unknown,
  ): Promise<{ readonly args: unknown; readonly usdCents?: bigint; readonly conversion?: ProposalConversion } | { readonly error: Exclude<EvaluateResult, Evaluation> }> {
    if (!asksForUsd(args)) return { args };
    const dollars = readDollars(args as Record<string, unknown>);
    if ("error" in dollars) return dollars;
    const { cents, rest } = dollars;
    const payIn = typeof rest.tokenIn === "string" ? rest.tokenIn.trim().toUpperCase() : "";
    if ((payIn !== "ETH" && payIn !== this.#network.currencySymbol.toUpperCase()) || rest.amountIn !== undefined || rest.amountOut !== undefined) {
      const message = 'amountUsd is the dollar value of the ETH paid: give it with tokenIn "ETH" and no amountIn or amountOut. For a token, give the amount in that token.';
      return { error: { kind: "invalid", error: { code: "INVALID_ARGUMENTS", message } } };
    }
    const read = await this.#chainReads.readPrice();
    if ("error" in read) return { error: { kind: "invalid", error: read.error } };
    const wei = usdCentsToWei(cents, read.quote);
    return { args: { ...rest, amountIn: formatEther(wei) }, usdCents: cents, conversion: toConversion(cents.toString(), read.quote) };
  }

  /**
   * As TransferChecks.primeJudges: the judge is asked about several swaps of one step in one call before they are
   * proposed one by one. Nothing is quoted, counted or created. Returns a function that drops what was not used.
   */
  async primeJudges(argsList: readonly unknown[]): Promise<() => void> {
    if (!this.#judges.batches || argsList.length < 2) return () => {};
    const requests: JudgeRequest[] = [];
    for (const args of argsList) {
      const n = this.#normalize(args, false);
      if ("error" in n) continue;
      const out = this.#intent.groundSwap(swapToGround(n), this.#groundContext("propose"));
      if (out.kind === "needs_judge") requests.push(out.request);
    }
    return this.#judges.prime(requests);
  }

  /**
   * The arguments as a swap request, or what to answer instead. The model's amounts are read as a transfer's are
   * (TransferChecks): one in words in digits, one with the user's comma read with the reader's rules, several readings
   * asked about with buttons. A missing value is a question with its field, as for a transfer (match.ts missingReasons).
   */
  #normalize(args: unknown, user: boolean): Extract<NormalizedSwap, { kind: "request" }> | { readonly error: Exclude<EvaluateResult, Evaluation> } {
    let read = args;
    if (!user) {
      const digits = amountsInDigits(args, SWAP_AMOUNTS);
      if (!digits.ok) return { error: { kind: "invalid", error: { code: "INVALID_ARGUMENTS", message: digits.message } } };
      const commas = amountsWithCommas(digits.args, SWAP_AMOUNTS, (key, a) => tokenUnit(key === "amountIn" ? a.tokenIn : a.tokenOut));
      if (commas.kind === "unclear") return { error: commas.outcome };
      const fractions = amountsAsFractions(commas.args, SWAP_AMOUNTS);
      if (fractions.kind === "unclear") return { error: fractions.outcome };
      read = fractions.args;
    }
    const n = normalizeSwapProposal(read, { tokens: this.#tokens, configuredChainId: this.#network.chainId, nativeSymbol: this.#network.currencySymbol });
    if (n.kind === "invalid") {
      return { error: { kind: "invalid", error: n.details.length ? { code: n.code, message: n.message, details: n.details } : { code: n.code, message: n.message } } };
    }
    if (n.kind === "clarification") {
      const reasons: ClarificationReason[] = [...new Set(n.missing.map((m) => MISSING_FIELD[m]))].map((field) => ({ field, code: "MISSING_VALUE" }));
      return { error: { kind: "clarification", missing: n.missing, questions: n.questions, reasons } };
    }
    return n;
  }

  /**
   * "Buy 1 ETH" names no asset to pay with, so the swap asks which one. The answers are the assets the wallet holds,
   * less the one bought: the page shows them as buttons, and a click names the asset in the chat as the user's own
   * message, so the intent layer still never takes an asset the user did not name. Nothing held: no buttons.
   */
  async #withPayChoices(out: Extract<EvaluateResult, { kind: "clarification" }>, args: unknown): Promise<EvaluateResult> {
    if (!out.reasons.some((r) => r.field === "pay" && !r.choices?.length)) return out;
    const raw = typeof args === "object" && args !== null ? (args as { tokenOut?: unknown }).tokenOut : undefined;
    const bought = typeof raw === "string" ? raw.trim().toUpperCase() : "";
    const isEth = (s: string) => s === "ETH" || s === this.#network.currencySymbol.toUpperCase();
    const held = (await this.#chainReads.heldAssets()).filter((s) => !(s.toUpperCase() === bought || (isEth(s.toUpperCase()) && isEth(bought))));
    if (!held.length) return out;
    const choices = held.slice(0, 4).map((s) => ({ label: s, reply: s }));
    return { ...out, reasons: out.reasons.map((r) => (r.field === "pay" && !r.choices?.length ? { ...r, choices } : r)) };
  }

  #groundContext(purpose: "check" | "propose"): GroundContext {
    return {
      addressBook: this.#addressBook,
      configuredChainId: this.#network.chainId,
      nativeSymbol: this.#network.currencySymbol,
      assetLabels: this.#tokens.list().map((t) => t.symbol),
      purpose,
      ...(this.#paidIn ? { paidIn: this.#paidIn } : {}),
    };
  }

  /** The model's swap against the user's messages (intent layer), with the judge's answer for a proposal. */
  async #ground(n: Extract<NormalizedSwap, { kind: "request" }>, purpose: "check" | "propose", usdCents?: bigint): Promise<SwapGroundOutcome> {
    const swap = { ...swapToGround(n), ...(usdCents !== undefined ? { usdCents } : {}) };
    const ctx = this.#groundContext(purpose);
    const out = this.#intent.groundSwap(swap, ctx);
    if (out.kind !== "needs_judge") return out;
    return this.#intent.groundSwap(swap, { ...ctx, judge: await this.#judges.ask(out.request) });
  }

  async #quoteAndCheck(normalized: Extract<NormalizedSwap, { kind: "request" }>, now: number, uniswap: UniswapConfig, pair: boolean): Promise<EvaluateResult> {

    // Quotes are read through the wallet's connection, so it must be on the app's network.
    const wrongNetwork = await this.#chainReads.wrongNetwork("prices cannot be read from another network");
    if (wrongNetwork) return { kind: "invalid", error: wrongNetwork };
    const pool = { tokenIn: this.#poolToken(uniswap, normalized.tokenIn), tokenOut: this.#poolToken(uniswap, normalized.tokenOut) };
    // Exact input: the pool paying the most out wins. Exact output: the pool needing the least in.
    const best =
      normalized.mode === "exact_input"
        ? await this.#chainReads.bestQuote(uniswap, pool, BigInt(normalized.amountInRaw))
        : await this.#chainReads.bestQuoteIn(uniswap, pool, BigInt(normalized.amountOutRaw));
    if (!best) {
      return {
        kind: "invalid",
        error: {
          code: "SWAP_QUOTE_UNAVAILABLE",
          message: `No Uniswap pool for ${assetLabel(normalized.tokenIn)} to ${assetLabel(normalized.tokenOut)} could quote this amount on ${this.#network.name}. The pool may not exist or may not hold enough to trade this amount. Try a smaller amount or a different pair of tokens.`,
        },
      };
    }

    // Only the policy sets slippage. A missing or invalid value is recorded as 0 here and fails
    // the `swap_slippage` check, so such a swap can never be approved.
    const bps = this.#policy().swapSlippageBps;
    const slippageBps = bps !== undefined && Number.isInteger(bps) && bps >= 0 && bps <= MAX_SLIPPAGE_BPS ? bps : 0;
    // The router checks the deadline against the block's timestamp. The next block is no earlier than the latest
    // one (a local chain moved forward, a computer clock behind) and, on a chain that mines only when asked
    // (Anvil), no earlier than now, however old its latest block is: count from the later of the two clocks, so
    // the deadline is never already past when the swap is included. This computer's clock alone if the block
    // cannot be read.
    const chainSeconds = await this.#wallet.getLatestBlockTimestamp().catch(() => null);
    const startSeconds = Math.max(chainSeconds !== null ? Number(chainSeconds) : 0, Math.floor(now / 1000));
    const common = {
      schemaVersion: "1.0" as const,
      kind: "uniswap_swap" as const,
      chainId: normalized.chainId,
      tokenIn: assetId(normalized.tokenIn),
      tokenOut: assetId(normalized.tokenOut),
      fee: best.fee,
      slippageBps,
      deadline: startSeconds + Math.ceil(this.#ttl / 1000) + SWAP_DEADLINE_GRACE_SECONDS,
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
    const intent: SwapIntent =
      normalized.mode === "exact_input"
        ? {
            ...common,
            mode: "exact_input",
            amountInRaw: normalized.amountInRaw,
            quotedAmountOutRaw: best.amount.toString(),
            minAmountOutRaw: minAmountOut(best.amount, slippageBps).toString(),
          }
        : {
            ...common,
            mode: "exact_output",
            amountOutRaw: normalized.amountOutRaw,
            quotedAmountInRaw: best.amount.toString(),
            maxAmountInRaw: maxAmountIn(best.amount, slippageBps).toString(),
          };
    // The most of tokenIn that can leave the wallet: what the balance, allowance and approval cover.
    const amountIn = BigInt(swapMaxIn(intent));
    const account = await this.#wallet.getAccount().catch(() => null);
    // The quote is only as fair as the pool's current price: compare it with the pool's own average.
    const fairPrice = swapFairPriceCheck(await this.#chainReads.poolPriceState(uniswap, pool, best.fee), this.#policy());
    const offline = [...this.swapOfflineChecks(intent), fairPrice];

    // Paying with a token: the router can only take it under an allowance. If everything else is
    // in order and the allowance is short, the user is asked for exactly this amount first.
    let tokenInChecks: CheckResult[] = [];
    if (normalized.tokenIn !== "ETH") {
      const [balance, allowance] = await this.#chainReads.tokenInState(normalized.tokenIn.address, account, uniswap);
      tokenInChecks = swapTokenInChecks(balance, allowance, amountIn, normalized.tokenIn);
      if (account && !hasFailure(offline) && balance !== null && balance >= amountIn && allowance !== null && allowance < amountIn) {
        const approve = await this.#evaluateApprove(intent, normalized.tokenIn, account, uniswap);
        // When the wallet can send both in one all-or-nothing transaction, the swap is proposed now
        // too, so the approval can never land without it.
        if (pair && !hasFailure(approve.checks) && (await this.#chainReads.batchSupport(account)) !== "none") {
          const pairedTokenIn = swapTokenInChecks(balance, amountIn, amountIn, normalized.tokenIn).map((x) =>
            x.id === "swap_allowance" ? c("swap_allowance", "pass", PAIRED_ALLOWANCE) : x,
          );
          const swap = await this.#swapEvaluation(intent, account, uniswap, [...offline, ...pairedTokenIn], true);
          return { ...approve, pairedSwap: swap };
        }
        return approve;
      }
    }
    return this.#swapEvaluation(intent, account, uniswap, [...offline, ...tokenInChecks], false);
  }

  /**
   * The swap transaction and its online checks. `paired`: its approval goes in the same
   * transaction, so the swap cannot be test-run on its own (the router has no allowance yet); it
   * gets a fixed gas limit for the fee bound and MetaMask tests the whole group before sending.
   */
  async #swapEvaluation(intent: SwapIntent, account: Address | null, uniswap: UniswapConfig, checksSoFar: CheckResult[], paired: boolean): Promise<Evaluation> {
    const base = buildSwap(intent, account ?? (ZeroAddress as Address), uniswap);
    const state = await this.#chainReads.onlineState(base, account);
    // A swap's gas depends on pool state that can change before it is mined (other trades, the
    // pool's per-block price-history write), so the limit gets a margin. Unused gas is not charged.
    // The balance check uses the larger limit, because that is what the node requires up front.
    const gasLimit = paired ? PAIRED_SWAP_GAS_LIMIT : state.gasEstimate !== null ? (state.gasEstimate * (100n + SWAP_GAS_MARGIN_PERCENT)) / 100n : null;
    const transaction: UnsignedTransaction = gasLimit !== null ? { ...base, gasLimit } : base;
    const online = runOnlineChecks(base, { ...state, gasEstimate: gasLimit }).map((x) =>
      paired && x.id === "gas_estimate" ? c("gas_estimate", "warn", PAIRED_SWAP_NOT_TESTED) : x,
    );
    return {
      kind: "evaluated",
      intent,
      recipientSource: "own_account",
      // Set by evaluateSwap from the intent layer (withGrounding); the Direct form's values are the user's own.
      provenance: [],
      confirmations: [],
      transaction,
      checks: [...checksSoFar, ...online],
      estimatedFeeWei: gasLimit !== null && state.gasPriceWei !== null ? (paired ? gasLimit : state.gasEstimate!) * state.gasPriceWei : null,
      account,
      walletChainId: state.walletChainId,
    };
  }

  /**
   * The approval a token swap needs first: `approve(router, amountIn)` on the token. Spender and
   * amount come from the app's config and the swap itself; nothing here comes from the agent
   * except the agent's note.
   */
  async #evaluateApprove(swap: SwapIntent, token: ListedToken, account: Address, uniswap: UniswapConfig): Promise<Evaluation> {
    const intent: Erc20ApproveIntent = {
      schemaVersion: "1.0",
      kind: "erc20_approve",
      chainId: swap.chainId,
      token: token.address,
      spender: uniswap.router,
      // Exact output: the maximum input, since the swap may need up to that much.
      amountRaw: swapMaxIn(swap),
      forSwap: { tokenOut: swap.tokenOut, mode: swap.mode },
      ...(swap.reason !== undefined ? { reason: swap.reason } : {}),
    };
    const base = buildErc20Approve(intent, account, uniswap);
    const state = await this.#chainReads.onlineState(base, account);
    const transaction: UnsignedTransaction = state.gasEstimate !== null ? { ...base, gasLimit: state.gasEstimate } : base;
    return {
      kind: "evaluated",
      intent,
      recipientSource: "app_contract",
      provenance: [],
      confirmations: [],
      transaction,
      checks: [...this.approveOfflineChecks(intent), ...runOnlineChecks(base, state)],
      estimatedFeeWei: state.gasEstimate !== null && state.gasPriceWei !== null ? state.gasEstimate * state.gasPriceWei : null,
      account,
      walletChainId: state.walletChainId,
    };
  }

  swapOfflineChecks(intent: SwapIntent): CheckResult[] {
    return runSwapOfflineChecks(intent, this.#policy(), {
      configuredChainId: this.#network.chainId,
      swapConfigured: this.#uniswap !== undefined,
      tokenIn: this.swapAsset(intent.tokenIn),
      tokenOut: this.swapAsset(intent.tokenOut),
    });
  }

  approveOfflineChecks(intent: Erc20ApproveIntent): CheckResult[] {
    return runApproveOfflineChecks(intent, this.#policy(), {
      configuredChainId: this.#network.chainId,
      router: this.#uniswap?.router,
      token: this.#rules.listedToken(intent.token),
    });
  }

  /** A stored swap side looked up now: "ETH", the listed token, or undefined when no longer listed. */
  swapAsset(side: string): SwapAsset | undefined {
    return side === "ETH" ? "ETH" : this.#rules.listedToken(side);
  }

  /** The ERC-20 a pool holds for a side: ETH is traded as WETH. */
  #poolToken(uniswap: UniswapConfig, asset: SwapAsset): Address {
    return (asset === "ETH" ? uniswap.weth : asset.address) as Address;
  }

  poolTokens(uniswap: UniswapConfig, intent: SwapIntent): { tokenIn: Address; tokenOut: Address } {
    const side = (s: string) => (s === "ETH" ? uniswap.weth : s) as Address;
    return { tokenIn: side(intent.tokenIn), tokenOut: side(intent.tokenOut) };
  }
}

const PAIRED_SWAP_GAS_LIMIT = 400_000n;

/**
 * Extra time after the proposal expires before the router refuses the swap: room for the wallet's
 * own confirmation and for the transaction to be included. An approved swap cannot be held back
 * and executed long after the user agreed to its price.
 */
const SWAP_DEADLINE_GRACE_SECONDS = 5 * 60;

/**
 * Extra gas limit for swaps over the estimate. Measured on Anvil: a swap estimated in the same
 * second as the pool's last update needs ~4,000 more gas when mined in a later second, and an
 * exact limit then reverts. Crossing more price ranges after other trades costs more again.
 */
const SWAP_GAS_MARGIN_PERCENT = 25n;

/** The swap arguments that hold an amount as text. */
const SWAP_AMOUNTS = ["amountIn", "amountOut"] as const;

/** A swap paid in ETH converted from dollars: the record the card and the price check before sending read. */
function withConversion(ev: Evaluation, conversion: ProposalConversion): Evaluation {
  return { ...ev, conversion, checks: [conversionCheck(conversion), ...ev.checks] };
}

/** A missing swap argument as the intent layer's field: the asset paid, the asset bought, the amount. */
const MISSING_FIELD: Readonly<Record<"tokenIn" | "tokenOut" | "amountIn", IntentField>> = { tokenIn: "pay", tokenOut: "receive", amountIn: "amount" };

/** A normalised swap as the intent layer checks it: each side resolved by trusted code, and the exact amount. */
function swapToGround(n: Extract<NormalizedSwap, { kind: "request" }>): SwapToGround {
  const side = (a: SwapAsset): SwapSide => (a === "ETH" ? { kind: "eth" } : { kind: "token", address: a.address, decimals: a.decimals, label: a.symbol });
  return {
    pay: side(n.tokenIn),
    receive: side(n.tokenOut),
    exact: n.mode === "exact_input" ? "pay" : "receive",
    amountRaw: BigInt(n.mode === "exact_input" ? n.amountInRaw : n.amountOutRaw),
  };
}

/**
 * The intent layer's result on a swap's evaluation: where its values came from, the ticks they need, and the user's
 * request. An approval proposed for the swap shows the same request; the ticks stay on the swap itself.
 */
function withGrounding(ev: Evaluation, g: Extract<SwapGroundOutcome, { kind: "intent" }>): Evaluation {
  const request = {
    provenance: g.provenance,
    ...(g.asked !== undefined ? { asked: g.asked } : {}),
    ...(g.pastedRequest !== undefined ? { pastedRequest: g.pastedRequest } : {}),
  };
  // As a transfer's card: one line per value saying where it came from (TransferChecks provenanceChecks).
  const swap = (e: Evaluation): Evaluation => ({
    ...e,
    ...request,
    confirmations: g.confirmations,
    ...(g.claim !== undefined ? { claim: g.claim } : {}),
    checks: [...provenanceChecks(g.provenance), ...e.checks],
  });
  if (ev.intent.kind === "uniswap_swap") return swap(ev);
  return { ...ev, ...request, ...(ev.pairedSwap ? { pairedSwap: swap(ev.pairedSwap) } : {}) };
}

/** Label for an error message: "ETH" or the token's trusted symbol. */
function assetLabel(asset: SwapAsset): string {
  return asset === "ETH" ? "ETH" : asset.symbol;
}
