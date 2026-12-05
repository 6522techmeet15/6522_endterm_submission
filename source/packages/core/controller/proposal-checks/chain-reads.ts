import type {
  Address,
  AtomicBatchSupport,
  Hex,
  TransactionWallet,
  UnsignedTransaction,
} from "../../wallet/types.js";
import type { NetworkConfig } from "../../../shared/config/networks.js";
import { toErrorInfo, type ErrorInfo } from "../../../shared/errors/errors.js";
import type { PriceFeedConfig } from "../../../shared/config/price-feeds.js";
import {
  DEFAULT_PRICE_MAX_AGE_SECONDS,
  DEFAULT_PRICE_MAX_MOVE_BPS,
  formatRate,
  rateMoveBps,
  readEthUsd,
  type EthUsdQuote,
} from "../../pricing/eth-usd.js";
import { swapMaxIn } from "../../intent/swap.js";
import type { Erc20RevokeIntent, Erc20TransferIntent } from "../../intent/transfer.js";
import type { SpendingPolicy } from "../../permissions/policy.js";
import { TokenRegistry } from "../../permissions/token-registry.js";
import { AccountReader } from "../../reads/account-reader.js";
import { decodeQuoteAmountIn, encodeQuoteExactOutputSingle } from "../../swap/uniswap.js";
import { bestQuoteOut, poolPriceState, quoteOut } from "../../swap/pool-reads.js";
import { batchSupport } from "../../batch/batch.js";
import { decodeUint256, encodeAllowance, encodeBalanceOf } from "../../tokens/erc20.js";
import {
  c,
  type CheckResult,
  type OnlineState,
  type TokenOnlineState,
} from "../../validation/checks.js";
import { priceWindowSeconds, type PoolPriceState } from "../../validation/swap-checks.js";
import type { RevokeOnlineState } from "../../validation/revoke-checks.js";
import type { UniswapConfig } from "../../../shared/config/uniswap.js";
import type { ProposalConversion, ProposalEns, ProposalRecord } from "../proposal-store.js";
import type { BalanceAsset, GroundBalance } from "../../intent/layer.js";
import type { EnsConfig } from "../../../shared/config/ens.js";
import { resolveEnsName, type EnsResolution } from "../../ens/ens.js";
import { sameAddress } from "../../wallet/address.js";

export interface ChainReadsOptions {
  readonly network: NetworkConfig;
  readonly now: () => number;
  readonly policy: () => SpendingPolicy;
  readonly priceFeed: PriceFeedConfig | undefined;
  /** The ENS registry names are looked up in; absent turns ENS names off. */
  readonly ens?: EnsConfig | undefined;
  readonly reader: AccountReader;
  readonly tokens: TokenRegistry;
  readonly wallet: TransactionWallet;
  readonly unminedTransfers: (account: Address, chainId: number, excludeId?: string) => Promise<ProposalRecord[]>;
  /**
   * Payments not sent yet: a card waiting for the user, or approved (proposal-store.ts ACTIVE_STATES). Only a whole
   * balance counts them (`wholeBalance`): "all of it" is what no other payment already holds. Absent: none.
   */
  readonly activeTransfers?: () => readonly ProposalRecord[];
}

/**
 * How many times this payment's fee at today's price a whole ETH balance keeps back (ChainReads.wholeBalance): the
 * base fee can rise before the payment is mined, and a wallet refuses a payment that leaves no room for its fee.
 */
export const FEE_HEADROOM = 2n;

/** How long a batch reuses the wallet's network, balance and fee price (ChainReads.shared). */
export const SHARED_STATE_MS = 15_000;

/** Unmined transfers of this token, and unmined swaps paying with it (at most their maximum input), in raw units. */
function pendingTokenRaws(inFlight: readonly ProposalRecord[], token: Address): bigint[] {
  return inFlight.flatMap((r) =>
    r.intent.kind === "erc20_transfer" && sameAddress(r.intent.token, token)
      ? [BigInt(r.intent.amountRaw)]
      : r.intent.kind === "uniswap_swap" && r.intent.tokenIn !== "ETH" && sameAddress(r.intent.tokenIn, token)
        ? [BigInt(swapMaxIn(r.intent))]
        : [],
  );
}

/**
 * What the checks read from the chain and the wallet (#102): the account's balance, fees and
 * unmined transfers, a token's state, an allowance, the ETH/USD price, an ENS name's address, Uniswap
 * quotes and pool prices, and whether the wallet can send a batch. Reads only: never writes a proposal.
 */
export class ChainReads {
  readonly #network: NetworkConfig;
  readonly #now: () => number;
  readonly #policy: () => SpendingPolicy;
  readonly #priceFeed: PriceFeedConfig | undefined;
  readonly #ens: EnsConfig | undefined;
  readonly #reader: AccountReader;
  readonly #tokens: TokenRegistry;
  readonly #wallet: TransactionWallet;
  readonly #unminedTransfers: (account: Address, chainId: number, excludeId?: string) => Promise<ProposalRecord[]>;
  readonly #activeTransfers: () => readonly ProposalRecord[];

  constructor(options: ChainReadsOptions) {
    this.#activeTransfers = options.activeTransfers ?? (() => []);
    this.#network = options.network;
    this.#now = options.now;
    this.#policy = options.policy;
    this.#priceFeed = options.priceFeed;
    this.#ens = options.ens;
    this.#reader = options.reader;
    this.#tokens = options.tokens;
    this.#wallet = options.wallet;
    this.#unminedTransfers = options.unminedTransfers;
  }

  /**
   * While a batch of payments is being made (`shared`, proposeBatchPayment): reads are reused instead of made again.
   * Every read goes through the light client, so 45 payments read one by one, twice, took over five minutes (live,
   * invoice 2041). The cache belongs to this ChainReads, not to the batch: any check made meanwhile (an automation's
   * payment) reuses it too, within the same limits:
   * - each payment's gas estimate, for the whole batch: it depends only on that transaction (the first pass reads them
   *   in parallel, proposing them one by one reuses them);
   * - the wallet's network, balance and fee price for SHARED_STATE_MS only: a payment sent earlier may be mined while
   *   the batch is made, and the balance must then drop. Unmined payments are counted on their own (onlineState).
   */
  #memo: Map<string, { readonly at: number; readonly read: Promise<unknown> }> | null = null;
  #sharing = 0;

  async shared<T>(work: () => Promise<T>): Promise<T> {
    if (this.#sharing++ === 0) this.#memo = new Map();
    try {
      return await work();
    } finally {
      if (--this.#sharing === 0) this.#memo = null;
    }
  }

  /** `read`, or the same read made in this batch less than `maxAgeMs` ago. */
  #read<T>(key: string, read: () => Promise<T>, maxAgeMs = SHARED_STATE_MS): Promise<T> {
    const memo = this.#memo;
    if (!memo) return read();
    const kept = memo.get(key);
    if (kept && this.#now() - kept.at <= maxAgeMs) return kept.read as Promise<T>;
    const out = read();
    memo.set(key, { at: this.#now(), read: out });
    out.catch(() => memo.delete(key)); // a failed read is tried again
    return out;
  }

  async safeChainId(): Promise<number | null> {
    try {
      return await this.#read("chainId", () => this.#wallet.getChainId());
    } catch {
      return null;
    }
  }

  /** WRONG_NETWORK when the wallet is not on the app's network, else null. `consequence` ends the message: what cannot be read. */
  async wrongNetwork(consequence: string): Promise<ErrorInfo | null> {
    const chainId = await this.safeChainId();
    if (chainId === this.#network.chainId) return null;
    return {
      code: "WRONG_NETWORK",
      message: `Wallet is on chain ${chainId ?? "unknown"}, but the app is configured for ${this.#network.name} (${this.#network.chainId}). Switch networks in the wallet; ${consequence}.`,
    };
  }

  async onlineState(
    tx: UnsignedTransaction,
    knownAccount?: Address | null,
    excludeId?: string,
  ): Promise<OnlineState & { readonly inFlight: readonly ProposalRecord[] }> {
    const account = knownAccount !== undefined ? knownAccount : await this.#wallet.getAccount().catch(() => null);
    const walletChainId = await this.safeChainId();
    if (!account) return { account: null, walletChainId, balanceWei: null, gasEstimate: null, gasPriceWei: null, inFlight: [] };
    const inFlight = await this.#unminedTransfers(account, tx.chainId, excludeId);
    const pending = {
      inFlight,
      pendingCount: inFlight.length,
      pendingSpendWei: inFlight.reduce((sum, r) => sum + r.transaction.value + (r.estimatedFeeWei ?? 0n), 0n),
    };
    const [balanceWei, gasPriceWei] = await Promise.all([
      this.#read(`balance:${account.toLowerCase()}`, () => this.#wallet.getBalance(account)).catch(() => null),
      this.#read("gasPrice", () => this.#wallet.getGasPrice()).catch(() => null),
    ]);
    let gasEstimate: bigint | null = null;
    let gasEstimateError: string | undefined;
    if (walletChainId === tx.chainId) {
      try {
        const key = `gas:${account.toLowerCase()}:${tx.chainId}:${tx.to.toLowerCase()}:${tx.value}:${tx.data}`;
        gasEstimate = await this.#read(key, () => this.#wallet.estimateGas({ ...tx, from: account }), Infinity);
      } catch (err) {
        gasEstimateError = toErrorInfo(err).message;
      }
    } else {
      gasEstimateError = "Your wallet is on a different network, so the transaction could not be tested. Switch networks in your wallet, then ask again.";
    }
    return gasEstimateError !== undefined
      ? { account, walletChainId, balanceWei, gasEstimate, gasEstimateError, gasPriceWei, ...pending }
      : { account, walletChainId, balanceWei, gasEstimate, gasPriceWei, ...pending };
  }

  /**
   * The assets the connected account holds any of: the network's currency, then each listed token, by symbol. Only
   * for offering answer buttons ("which token should be swapped from?"), never for choosing one: an unreadable
   * balance just leaves its asset out, and no account or another network gives none.
   */
  async heldAssets(): Promise<string[]> {
    try {
      const account = await this.#wallet.getAccount();
      if (!account || (await this.safeChainId()) !== this.#network.chainId) return [];
      const eth = this.#wallet.getBalance(account).then((b) => b > 0n, () => false);
      const tokens = this.#tokens.list().map((t) => this.#reader.tokenBalanceRaw(t.address, account).then((b) => (b > 0n ? t.symbol : null), () => null));
      const [hasEth, ...held] = await Promise.all([eth, ...tokens]);
      return [...(hasEth ? [this.#network.currencySymbol] : []), ...held.filter((s): s is string => typeof s === "string")];
    } catch {
      return [];
    }
  }

  /**
   * The user's whole balance of one asset, for "send all my ETH to Rahul" (#299; intent/layer/whole-balance.ts). Read
   * through the checked reads (two nodes, or the light client) for the connected account, less what its other payments
   * of the asset will still spend (unmined ones, and cards waiting for the user or approved: "all" is what no other
   * payment already holds, so one request for all of it never opens two cards for all of it) and, for ETH,
   * FEE_HEADROOM times this payment's fee at today's price: a wallet may want room for a higher fee than it pays, and
   * what the fee does not use stays. Fails closed: a read that fails or that the nodes disagree on is an error, never a
   * guess.
   */
  async wholeBalance(asset: BalanceAsset, recipient: Address, account: Address | null): Promise<{ readonly balance: GroundBalance } | { readonly error: ErrorInfo }> {
    if (!account) {
      return { error: { code: "WALLET_NOT_CONNECTED", message: "No wallet account is connected, so your balance cannot be read. Connect your wallet, then ask again." } };
    }
    const chainId = await this.safeChainId();
    if (chainId !== this.#network.chainId) {
      return {
        error: {
          code: "WRONG_NETWORK",
          message: `Wallet is on chain ${chainId ?? "unknown"}, but the app is configured for ${this.#network.name} (${this.#network.chainId}). Switch networks in the wallet; your balance cannot be read from another network.`,
        },
      };
    }
    try {
      const unmined = await this.#unminedTransfers(account, this.#network.chainId);
      const seen = new Set(unmined.map((r) => r.id));
      const waiting = this.#activeTransfers().filter((r) => !seen.has(r.id) && sameAddress(r.transaction.from, account) && r.transaction.chainId === this.#network.chainId);
      const inFlight = [...unmined, ...waiting];
      if (asset.kind === "token") {
        const balance = await this.#reader.tokenBalanceRaw(asset.address, account);
        const pending = pendingTokenRaws(inFlight, asset.address).reduce((a, b) => a + b, 0n);
        return { balance: { asset, balance, pending, feeReserve: 0n, amount: balance - pending } };
      }
      const [balance, gasPrice] = await Promise.all([this.#wallet.getBalance(account), this.#wallet.getGasPrice()]);
      const gas = await this.#wallet.estimateGas({ chainId: this.#network.chainId, from: account, to: recipient, value: 0n, data: "0x" });
      const pending = inFlight.reduce((sum, r) => sum + r.transaction.value + (r.estimatedFeeWei ?? 0n), 0n);
      const feeReserve = gas * gasPrice * FEE_HEADROOM;
      return { balance: { asset, balance, pending, feeReserve, amount: balance - pending - feeReserve } };
    } catch (err) {
      return { error: toErrorInfo(err) };
    }
  }

  /** Live token facts for the online checks: the sender's balance and, on request, the contract itself. */
  async tokenOnlineState(
    intent: Erc20TransferIntent,
    account: Address | null,
    options: { readonly verifyContract: boolean; readonly decimals?: number | undefined; readonly inFlight: readonly ProposalRecord[] },
  ): Promise<TokenOnlineState> {
    const token = intent.token as Address;
    const pendingRaws = pendingTokenRaws(options.inFlight, token);
    let contractError: string | undefined;
    if (options.verifyContract) {
      try {
        const listed = this.#tokens.resolve(token);
        const info = await this.#reader.tokenInfo(listed.status === "listed" ? { listed: listed.token } : { unlisted: token });
        // The amount shown to the user was formatted with these decimals; they must still hold.
        if (options.decimals !== info.decimals) contractError = "The token's decimals changed since this was proposed, so the amount may be wrong. Ask the assistant to propose it again.";
      } catch (err) {
        contractError = toErrorInfo(err).message;
      }
    }
    let balanceRaw: bigint | null = null;
    if (account) {
      try {
        balanceRaw = await this.#reader.tokenBalanceRaw(token, account);
      } catch {
        balanceRaw = null;
      }
    }
    // Amounts in messages use the trusted list's label only: an unlisted token's own symbol may imitate another.
    const listed = this.#tokens.resolve(token);
    const decimals = listed.status === "listed" ? listed.token.decimals : options.decimals;
    return {
      recipient: intent.recipient as Address,
      amountRaw: BigInt(intent.amountRaw),
      balanceRaw,
      pendingRaw: pendingRaws.reduce((a, b) => a + b, 0n),
      pendingCount: pendingRaws.length,
      ...(contractError !== undefined ? { contractError } : {}),
      ...(decimals !== undefined ? { decimals } : {}),
      ...(listed.status === "listed" ? { label: listed.token.symbol } : {}),
    };
  }

  /** The user's balance of the token paid, and how much of it the router may take. Null when unreadable. */
  async tokenInState(token: Address, account: Address | null, uniswap: UniswapConfig): Promise<[bigint | null, bigint | null]> {
    if (!account) return [null, null];
    const read = async (data: Hex) => {
      try {
        return decodeUint256(await this.#wallet.call({ to: token, data }), "uint256");
      } catch {
        return null;
      }
    };
    return Promise.all([read(encodeBalanceOf(account)), read(encodeAllowance(account, uniswap.router as Address))]);
  }

  /**
   * Live facts for a revoke: the current allowance, whether a revoke of the same allowance is
   * already on its way, and (before execution) that the token contract still answers as expected.
   */
  async revokeOnlineState(
    intent: Erc20RevokeIntent,
    account: Address | null,
    inFlight: readonly ProposalRecord[],
    options: { readonly verifyContract: boolean; readonly decimals?: number | undefined },
  ): Promise<RevokeOnlineState> {
    const token = intent.token as Address;
    const spender = intent.spender as Address;
    let contractError: string | undefined;
    if (options.verifyContract) {
      try {
        const listed = this.#tokens.resolve(token);
        const info = await this.#reader.tokenInfo(listed.status === "listed" ? { listed: listed.token } : { unlisted: token });
        if (options.decimals !== info.decimals) contractError = "The token's decimals differ from when this revoke was proposed.";
      } catch (err) {
        contractError = toErrorInfo(err).message;
      }
    }
    const revokePending = inFlight.some((r) => r.intent.kind === "erc20_revoke" && sameAddress(r.intent.token, token) && sameAddress(r.intent.spender, spender));
    return {
      allowanceRaw: account ? await this.readAllowance(token, account, spender) : null,
      revokePending,
      ...(contractError !== undefined ? { contractError } : {}),
    };
  }

  /** `allowance(owner, spender)` through the user's own connection; null when it cannot be read. */
  async readAllowance(token: Address, owner: Address, spender: Address): Promise<bigint | null> {
    try {
      return decodeUint256(await this.#wallet.call({ to: token, data: encodeAllowance(owner, spender) }), "allowance");
    } catch {
      return null;
    }
  }

  /** The ETH/USD price from the app's own feed, checked for shape, sign and age; or why there is none. */
  async readPrice(): Promise<{ readonly quote: EthUsdQuote } | { readonly error: ErrorInfo }> {
    const maxAge = this.#policy().usdPriceMaxAgeSeconds ?? DEFAULT_PRICE_MAX_AGE_SECONDS;
    try {
      return { quote: await readEthUsd(this.#wallet, this.#priceFeed, Math.floor(this.#now() / 1000), maxAge) };
    } catch (error) {
      return { error: toErrorInfo(error) };
    }
  }

  /**
   * The price a dollar amount was converted at still holds: the feed is fresh and has moved no more
   * than the policy allows. Otherwise nothing is sent and the user asks again for a new amount; the
   * amount is never changed silently.
   */
  async priceStillHolds(conversion: ProposalConversion): Promise<CheckResult> {
    const read = await this.readPrice();
    if ("error" in read) return c("usd_rate_current", "fail", `${read.error.message} The dollar amount was not sent.`);
    const maxMove = this.#policy().usdMaxPriceMoveBps ?? DEFAULT_PRICE_MAX_MOVE_BPS;
    const moved = rateMoveBps(BigInt(conversion.answer), read.quote.answer);
    const percent = `${(moved / 100).toFixed(2)}%`;
    if (read.quote.decimals !== conversion.decimals || !sameAddress(read.quote.feed, conversion.feed) || moved > maxMove) {
      return c(
        "usd_rate_current",
        "fail",
        `The ETH price moved ${percent} since this was prepared (from $${formatRate({ answer: BigInt(conversion.answer), decimals: conversion.decimals })} to $${formatRate(read.quote)}), more than the ${(maxMove / 100).toFixed(2)}% allowed, so nothing was sent. Ask again for a new amount.`,
      );
    }
    return c("usd_rate_current", "pass", `The ETH price is still within ${(maxMove / 100).toFixed(2)}% of the quoted price (moved ${percent}).`);
  }

  /**
   * The address an ENS name points to, read from the app's own registry on the app's network; or why
   * there is none. A wallet on another network would read another network's names, so it is refused.
   */
  async resolveEns(name: string): Promise<{ readonly resolution: EnsResolution } | { readonly error: ErrorInfo }> {
    const chainId = await this.safeChainId();
    if (chainId !== null && chainId !== this.#network.chainId) {
      return { error: { code: "WRONG_NETWORK", message: `The wallet is on another network, so the ENS name was not looked up. Switch the wallet to ${this.#network.name}, then ask again.` } };
    }
    try {
      return { resolution: await resolveEnsName(this.#wallet, this.#ens, name, this.#network.name) };
    } catch (error) {
      return { error: toErrorInfo(error) };
    }
  }

  /**
   * An ENS name still points to the transfer's recipient, read now from the same registry. A name can
   * change owner or address after the card was made: then nothing is sent, and the user asks again.
   */
  async ensStillResolves(ens: ProposalEns, recipient: string): Promise<CheckResult> {
    const read = await this.resolveEns(ens.name);
    if ("error" in read) return c("recipient_ens", "fail", `${read.error.message} The ENS name ${ens.name} could not be checked again, so nothing was sent.`);
    if (!sameAddress(read.resolution.address, recipient) || !sameAddress(read.resolution.registry, ens.registry)) {
      return c(
        "recipient_ens",
        "fail",
        `The ENS name ${ens.name} now points to ${read.resolution.address}, not to ${recipient} as when this was prepared, so nothing was sent. Ask again if you still want to pay ${ens.name}.`,
      );
    }
    return c("recipient_ens", "pass", `The ENS name ${ens.name} still points to ${recipient} on ${ens.network}.`);
  }

  /** Quoter output for one pool; null when that pool cannot quote (absent, empty, RPC error). */
  async quote(uniswap: UniswapConfig, pool: { tokenIn: Address; tokenOut: Address }, amountIn: bigint, fee: number): Promise<bigint | null> {
    return quoteOut(this.#wallet, uniswap, pool, amountIn, fee);
  }

  /** Exact output: the input one pool needs for exactly `amountOut`; null when it cannot quote. */
  async quoteIn(uniswap: UniswapConfig, pool: { tokenIn: Address; tokenOut: Address }, amountOut: bigint, fee: number): Promise<bigint | null> {
    try {
      const data = await this.#wallet.call({
        to: uniswap.quoter as Address,
        data: encodeQuoteExactOutputSingle({ tokenIn: pool.tokenIn, tokenOut: pool.tokenOut, fee, amountOut }),
      });
      return decodeQuoteAmountIn(data);
    } catch {
      return null;
    }
  }

  /** The largest output over every configured fee tier (pool-reads.ts). */
  async bestQuote(uniswap: UniswapConfig, pool: { tokenIn: Address; tokenOut: Address }, amountIn: bigint): Promise<{ fee: number; amount: bigint } | null> {
    return bestQuoteOut(this.#wallet, uniswap, pool, amountIn);
  }

  /** Exact output: quotes every configured tier and keeps the one that needs the least input. */
  async bestQuoteIn(uniswap: UniswapConfig, pool: { tokenIn: Address; tokenOut: Address }, amountOut: bigint): Promise<{ fee: number; amount: bigint } | null> {
    const quotes = await Promise.all(uniswap.feeTiers.map(async (fee) => ({ fee, amount: await this.quoteIn(uniswap, pool, amountOut, fee) })));
    let best: { fee: number; amount: bigint } | null = null;
    for (const q of quotes) {
      if (q.amount !== null && q.amount > 0n && (best === null || q.amount < best.amount)) best = { fee: q.fee, amount: q.amount };
    }
    return best;
  }

  /** The pool's current and time-weighted mean tick over the policy's window (pool-reads.ts). */
  async poolPriceState(uniswap: UniswapConfig, pool: { tokenIn: Address; tokenOut: Address }, fee: number): Promise<PoolPriceState> {
    return poolPriceState(this.#wallet, uniswap, pool, fee, priceWindowSeconds(this.#policy()));
  }

  async batchSupport(account: Address): Promise<AtomicBatchSupport> {
    return batchSupport(this.#wallet, this.#network, account);
  }
}
