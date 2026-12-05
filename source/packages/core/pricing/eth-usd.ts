import { Interface } from "ethers";
import type { Address, Hex } from "../wallet/types.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import type { PriceFeedConfig } from "../../shared/config/price-feeds.js";

/**
 * Dollar amounts paid in ETH ("pay $10 to Rahul"). The ETH/USD price comes only from the app's trusted
 * Chainlink feed (`packages/shared/config/price-feeds.ts`), read with `eth_call` through the RPC the app
 * already uses. The model never supplies a price, and nothing here calls a price API.
 *
 * All money is `bigint`: dollar amounts in whole cents, ETH in wei, the price as the feed's integer.
 */

/** A price read from the feed, checked for shape, sign and age. */
export interface EthUsdQuote {
  /** Dollars per ETH, scaled by 10^decimals (Chainlink's `answer`). */
  readonly answer: bigint;
  readonly decimals: number;
  readonly roundId: bigint;
  /** When the feed last updated, in Unix seconds. */
  readonly updatedAt: number;
  readonly feed: Address;
  /** Where the price came from, for the card. */
  readonly label: string;
}

/** Anything that can make a read-only contract call (the wallet adapter does). */
export interface ContractCaller {
  call(request: { readonly to: Address; readonly data: Hex }): Promise<Hex>;
}

/** Most a price may be older than now: one hour, Chainlink's ETH/USD heartbeat. */
/** The agent tool that converts a dollar amount the user gave to ETH at this feed's price (compute_usd_to_eth). */
export const CONVERT_USD_TOOL = "compute_usd_to_eth";

export const DEFAULT_PRICE_MAX_AGE_SECONDS = 3600;
/** Most the price may move between proposal and sending: 1%. */
export const DEFAULT_PRICE_MAX_MOVE_BPS = 100;
/** A feed time this far ahead of the local clock is still accepted (clocks differ slightly). */
const CLOCK_SKEW_SECONDS = 120;

const aggregator = new Interface([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

export const NO_FEED_MESSAGE = "Dollar amounts cannot be converted to ETH on this network. Give the amount in ETH instead.";
export const PRICE_READ_FAILED_MESSAGE =
  "The ETH price could not be read from the network, so nothing was prepared. Check your connection and ask again, or give the amount in ETH.";
export const WRONG_FEED_MESSAGE =
  "The price feed on this network is not the one ETHPS expects, so dollar amounts are not converted. Give the amount in ETH instead.";
export const NO_USABLE_PRICE_MESSAGE =
  "The price feed has no usable ETH price right now, so nothing was prepared. Try again later, or give the amount in ETH.";

export function staleMessage(ageSeconds: number, maxAgeSeconds: number): string {
  return `The latest ETH price is ${minutes(ageSeconds)} old and ETHPS uses prices up to ${minutes(maxAgeSeconds)} old, so nothing was prepared. Try again later, or give the amount in ETH.`;
}

/**
 * Reads and checks the ETH/USD price. Throws `PRICE_UNAVAILABLE` when there is no feed, the call fails,
 * the contract is not the configured feed (decimals or description differ), or the answer is not a
 * positive, complete round; throws `PRICE_STALE` when it is older than `maxAgeSeconds`.
 */
export async function readEthUsd(caller: ContractCaller, feed: PriceFeedConfig | undefined, nowSeconds: number, maxAgeSeconds: number): Promise<EthUsdQuote> {
  if (!feed) throw new AccessLayerError("PRICE_UNAVAILABLE", NO_FEED_MESSAGE);
  const to = feed.ethUsd as Address;
  let decimalsData: Hex;
  let descriptionData: Hex;
  let roundData: Hex;
  try {
    [decimalsData, descriptionData, roundData] = await Promise.all([
      caller.call({ to, data: aggregator.encodeFunctionData("decimals") as Hex }),
      caller.call({ to, data: aggregator.encodeFunctionData("description") as Hex }),
      caller.call({ to, data: aggregator.encodeFunctionData("latestRoundData") as Hex }),
    ]);
  } catch {
    throw new AccessLayerError("PRICE_UNAVAILABLE", PRICE_READ_FAILED_MESSAGE);
  }
  let decimals: number;
  let description: string;
  let roundId: bigint;
  let answer: bigint;
  let updatedAt: bigint;
  let answeredInRound: bigint;
  try {
    decimals = Number(aggregator.decodeFunctionResult("decimals", decimalsData)[0]);
    description = String(aggregator.decodeFunctionResult("description", descriptionData)[0]);
    const r = aggregator.decodeFunctionResult("latestRoundData", roundData);
    roundId = BigInt(r[0]);
    answer = BigInt(r[1]);
    updatedAt = BigInt(r[3]);
    answeredInRound = BigInt(r[4]);
  } catch {
    // An account without code returns "0x", which does not decode: not the configured feed.
    throw new AccessLayerError("PRICE_UNAVAILABLE", WRONG_FEED_MESSAGE);
  }
  if (decimals !== feed.decimals || description !== feed.description) {
    throw new AccessLayerError("PRICE_UNAVAILABLE", WRONG_FEED_MESSAGE);
  }
  if (answer <= 0n || updatedAt === 0n || answeredInRound < roundId) {
    throw new AccessLayerError("PRICE_UNAVAILABLE", NO_USABLE_PRICE_MESSAGE);
  }
  const updated = Number(updatedAt);
  if (!Number.isSafeInteger(updated) || updated > nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new AccessLayerError("PRICE_UNAVAILABLE", NO_USABLE_PRICE_MESSAGE);
  }
  const age = Math.max(0, nowSeconds - updated);
  if (age > maxAgeSeconds) throw new AccessLayerError("PRICE_STALE", staleMessage(age, maxAgeSeconds));
  return { answer, decimals, roundId, updatedAt: updated, feed: to, label: feed.label };
}

/**
 * Wei for a dollar amount in cents at the quoted price, rounded up so the recipient gets at least the
 * dollar amount at that price: ceil(cents * 10^16 * 10^decimals / answer).
 */
export function usdCentsToWei(cents: bigint, quote: Pick<EthUsdQuote, "answer" | "decimals">): bigint {
  if (cents < 0n) throw new RangeError("cents must not be negative");
  if (quote.answer <= 0n) throw new RangeError("answer must be positive");
  const numerator = cents * 10n ** 16n * 10n ** BigInt(quote.decimals);
  return (numerator + quote.answer - 1n) / quote.answer;
}

/** Dollar value of `wei` at the quoted price, in cents, rounded down. For display only. */
export function weiToUsdCents(wei: bigint, quote: Pick<EthUsdQuote, "answer" | "decimals">): bigint {
  return (wei * quote.answer) / (10n ** 16n * 10n ** BigInt(quote.decimals));
}

/** How far `now` is from `then`, in basis points of `then`, rounded up. */
export function rateMoveBps(then: bigint, now: bigint): number {
  if (then <= 0n) throw new RangeError("then must be positive");
  const diff = now > then ? now - then : then - now;
  return Number((diff * 10_000n + then - 1n) / then);
}

/**
 * A dollar amount as typed or sent by the model ("10", "10.5", "10.50") in whole cents, or null when it
 * is not a plain positive number with at most two decimals (no sign, spaces, commas or exponent).
 */
export function parseUsdCents(text: string): bigint | null {
  const m = /^(0|[1-9][0-9]{0,11})(?:\.([0-9]{1,2}))?$/.exec(text);
  if (!m) return null;
  const cents = BigInt(m[1] as string) * 100n + BigInt((m[2] ?? "").padEnd(2, "0") || "0");
  return cents > 0n ? cents : null;
}

/** Cents as dollars with two decimals and thousands separators: 123456n → "1,234.56". */
export function formatUsdCents(cents: bigint): string {
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${whole}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** The quoted price in dollars per ETH, two decimals, rounded down: "1,680.16". */
export function formatRate(quote: Pick<EthUsdQuote, "answer" | "decimals">): string {
  const cents = quote.decimals >= 2 ? quote.answer / 10n ** BigInt(quote.decimals - 2) : quote.answer * 10n ** BigInt(2 - quote.decimals);
  return formatUsdCents(cents);
}

function minutes(seconds: number): string {
  if (seconds < 120) return `${seconds} seconds`;
  const m = Math.floor(seconds / 60);
  return m < 120 ? `${m} minutes` : `${Math.floor(m / 60)} hours`;
}
