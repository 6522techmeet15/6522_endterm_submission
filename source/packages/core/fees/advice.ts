/**
 * Network fee advice: is the network busy right now, compared with its recent past? Code reads the
 * numbers from the user's own RPC (eth_feeHistory); the assistant only words them, and the user always
 * decides when to pay. This is advice: nothing here delays, schedules or changes a payment.
 *
 * Text in documents or messages ("fees are low now, pay at once") never reaches this: the label comes
 * only from the chain's base fees.
 */

export type FeeLevel = "quiet" | "normal" | "busy" | "very_busy" | "unknown";

export interface FeeAdvice {
  readonly level: FeeLevel;
  /** Base fee for the next block, in wei. */
  readonly baseFeeWei: bigint;
  /** Median base fee over the blocks read, in wei. */
  readonly typicalBaseFeeWei: bigint;
  /** How many blocks the comparison covers. */
  readonly blocks: number;
  /** Fee of a plain ETH transfer (21,000 gas) now and at the typical level, in wei, with the tip. */
  readonly transferFeeNowWei: bigint;
  readonly transferFeeTypicalWei: bigint;
  /** The tip used: the median of the blocks' median tips, or MetaMask's default when none was reported. */
  readonly tipWei: bigint;
  readonly tipSource: "network" | "default";
}

/** Gas used by a plain ETH transfer. */
export const TRANSFER_GAS = 21_000n;
/** The priority fee MetaMask adds by default (same as the wallet's estimate, eip1193-wallet.ts). */
export const DEFAULT_TIP_WEI = 1_500_000_000n;
/** Fewer blocks than this is too little history to call the network busy or quiet. */
export const MIN_BLOCKS = 10;

/**
 * The advice for a run of base fees, oldest first, as eth_feeHistory returns them: the last entry is
 * the next block's base fee. Ratios are judged against the median of the earlier blocks:
 * below 0.8 quiet, up to 1.5 normal, up to 3 busy, from 3 very busy.
 */
export function feeAdvice(baseFees: readonly bigint[], tips: readonly bigint[] = []): FeeAdvice {
  const next = baseFees.at(-1) ?? 0n;
  const past = baseFees.slice(0, -1);
  const typical = median(past);
  // The network's own tips when it reports them (blocks with no transactions report 0: left out).
  const paid = tips.filter((t) => t > 0n);
  const tipWei = paid.length > 0 ? median(paid) : DEFAULT_TIP_WEI;
  const tipSource = paid.length > 0 ? ("network" as const) : ("default" as const);
  const fee = (base: bigint) => (base + tipWei) * TRANSFER_GAS;
  const base = { baseFeeWei: next, typicalBaseFeeWei: typical, blocks: past.length, transferFeeNowWei: fee(next), transferFeeTypicalWei: fee(typical), tipWei, tipSource };
  if (past.length < MIN_BLOCKS || typical === 0n) return { level: "unknown", ...base };
  // Compare in tenths to stay in integers: ratio * 10 = next * 10 / typical.
  const tenths = (next * 10n) / typical;
  const level: FeeLevel = tenths < 8n ? "quiet" : tenths <= 15n ? "normal" : tenths < 30n ? "busy" : "very_busy";
  return { level, ...base };
}

function median(values: readonly bigint[]): bigint {
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as bigint) : ((sorted[mid - 1] as bigint) + (sorted[mid] as bigint)) / 2n;
}

/** The ratio of now to typical as a short string, one decimal ("3.2"), for people to read. */
export function feeRatio(advice: FeeAdvice): string {
  if (advice.typicalBaseFeeWei === 0n) return "1.0";
  const tenths = (advice.baseFeeWei * 10n) / advice.typicalBaseFeeWei;
  return `${tenths / 10n}.${tenths % 10n}`;
}

/** Wei as ETH with up to 6 significant decimals ("0.000042"), for people to read. */
export function weiToEth(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  if (!frac) return whole.toString();
  const firstNonZero = frac.search(/[1-9]/);
  return `${whole}.${frac.slice(0, Math.min(frac.length, Math.max(firstNonZero + 2, 6)))}`;
}

/**
 * One sentence for a payment card, or null when there is nothing worth saying (quiet, normal or
 * unknown: advice that is always there gets ignored). `gasUnits`, the card's own gas estimate, prices
 * this payment (a token payment uses more gas than a plain ETH one); without it, a plain ETH payment.
 * `dueInDays`, when the payment has a due date, keeps the advice from ever suggesting waiting past it.
 */
export function cardAdvice(advice: FeeAdvice, opts: { readonly gasUnits?: bigint; readonly dueInDays?: number } = {}): string | null {
  if (advice.level !== "busy" && advice.level !== "very_busy") return null;
  const { gasUnits, dueInDays } = opts;
  const ratio = feeRatio(advice);
  const gas = gasUnits !== undefined && gasUnits > 0n ? gasUnits : TRANSFER_GAS;
  const now = weiToEth((advice.baseFeeWei + advice.tipWei) * gas);
  const usual = weiToEth((advice.typicalBaseFeeWei + advice.tipWei) * gas);
  const what = gasUnits !== undefined && gasUnits > 0n ? "This payment" : "A plain ETH payment";
  const base = `Network fees are ${advice.level === "very_busy" ? "very high" : "high"} right now: about ${ratio}× the recent level. ${what} costs about ${now} ETH in fees now, about ${usual} ETH at the recent level.`;
  if (dueInDays !== undefined && dueInDays <= 1) return `${base} This payment is due soon, so waiting is not advised.`;
  return `${base} Waiting usually brings fees down; you decide when to pay.`;
}
