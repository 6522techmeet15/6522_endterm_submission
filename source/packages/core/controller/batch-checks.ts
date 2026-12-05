import type { BudgetGuard } from "./budget-guard.js";
import type { Spend } from "../permissions/budgets.js";
import { formatEther, formatUnits } from "ethers";
import type { Address, BatchCall, TransactionWallet, UnsignedTransaction } from "../wallet/types.js";
import { batchDigest, encodeBatchExecute } from "../batch/batch.js";
import { checkFeasibility, ETH_ASSET, type FeasibilitySpend } from "../batch/feasibility.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import { approvalDigest } from "../authorization/approval.js";
import { swapMaxIn } from "../intent/swap.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import { decodeUint256, encodeBalanceOf } from "../tokens/erc20.js";
import { c, type CheckResult } from "../validation/checks.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";
import type { ProposalRecord } from "./proposal-store.js";
import { ProposalRules } from "./rules.js";
import { BATCH_NOT_TEST_RUN, PAIR_INCOMPLETE } from "./messages.js";
import { sameAddress } from "../wallet/address.js";

export interface BatchChecksOptions {
  readonly budget: BudgetGuard;
  readonly network: NetworkConfig;
  readonly policy: () => SpendingPolicy;
  readonly rules: ProposalRules;
  readonly uniswap: UniswapConfig | undefined;
  readonly wallet: TransactionWallet;
}

/**
 * What a group must pass on top of each payment's own checks: the checks over all payments together,
 * the rule that a swap and its approval travel together, and the group's digest. Part of BatchFlow
 * (batches.ts); split out of it (#139).
 */
export class BatchChecks {
  readonly #budget: BudgetGuard;
  readonly #network: NetworkConfig;
  readonly #policy: () => SpendingPolicy;
  readonly #rules: ProposalRules;
  readonly #uniswap: UniswapConfig | undefined;
  readonly #wallet: TransactionWallet;

  constructor(options: BatchChecksOptions) {
    this.#budget = options.budget;
    this.#network = options.network;
    this.#policy = options.policy;
    this.#rules = options.rules;
    this.#uniswap = options.uniswap;
    this.#wallet = options.wallet;
  }

  /**
   * A swap that relies on an approval in the same group must have that approval before it, and an
   * approval made for a swap must have that swap after it: never one without the other.
   */
  assertPairsComplete(records: readonly ProposalRecord[]): void {
    const index = new Map(records.map((r, i) => [r.id, i]));
    records.forEach((r, i) => {
      if (r.intent.kind === "erc20_approve") {
        const at = r.pairedSwapId !== undefined ? index.get(r.pairedSwapId) : undefined;
        const swap = at !== undefined ? records[at] : undefined;
        const ok =
          at !== undefined &&
          at > i &&
          swap !== undefined &&
          swap.intent.kind === "uniswap_swap" &&
          swap.pairedApprovalId === r.id &&
          swap.intent.tokenIn.toLowerCase() === r.intent.token.toLowerCase() &&
          BigInt(r.intent.amountRaw) >= BigInt(swapMaxIn(swap.intent)) &&
          this.#uniswap !== undefined &&
          sameAddress(r.intent.spender, this.#uniswap.router);
        if (!ok) throw new AccessLayerError("BATCH_INVALID", PAIR_INCOMPLETE);
      }
      if (r.intent.kind === "uniswap_swap" && r.pairedApprovalId !== undefined) {
        const at = index.get(r.pairedApprovalId);
        if (at === undefined || at > i) throw new AccessLayerError("BATCH_INVALID", PAIR_INCOMPLETE);
      }
    });
  }

  /**
   * What a group takes from the budgets: each payment's amount, and the network fee of the one
   * transaction they share (in place of each payment's own fee estimate).
   */
  spendsTogether(records: readonly ProposalRecord[], feeBoundWei: bigint | null): Spend[] {
    const fee = feeBoundWei ?? records.reduce((sum, r) => sum + (r.estimatedFeeWei ?? 0n), 0n);
    return [...records.flatMap((r) => this.#budget.spendsOf(r, { fee: false })), ...(fee > 0n ? [{ asset: "ETH" as const, amount: fee, fee: true }] : [])];
  }

  /** The digest the user approves for a group: every payment's own digest and call, in order. */
  digestOf(from: Address, records: readonly ProposalRecord[]): string {
    return batchDigest(this.#network.chainId, from, records.map((r) => ({ digest: approvalDigest(r.transaction, r.conversion), call: callOf(r) })));
  }

  /**
   * Checks over all payments of a group together, against fresh balances less `reserved` (what
   * earlier approved pages of the same request will still take, #410). The balance checks run the
   * shared feasibility rules, the same the card runs as the user unticks payments.
   */
  async together(
    records: readonly ProposalRecord[],
    account: Address,
    support: "supported" | "ready",
    reserved: Readonly<Record<string, bigint>> = {},
  ): Promise<{ checks: CheckResult[]; feeBoundWei: bigint | null; balances: Record<string, bigint | null> }> {
    const checks: CheckResult[] = [];
    const [balanceWei, gasPriceWei] = await Promise.all([
      this.#wallet.getBalance(account).catch(() => null),
      this.#wallet.getGasPrice().catch(() => null),
    ]);
    let gas = records.reduce((sum, r) => sum + (r.transaction.gasLimit ?? 21_000n), 0n) + BATCH_GAS_OVERHEAD + (support === "ready" ? BATCH_UPGRADE_GAS : 0n);
    // An account that already runs MetaMask's batch code can test-run the whole group, exactly as it
    // will be sent. That is the only estimate that counts what happens inside it (on Sepolia, paying
    // three new accounts from inside a group used 609,745 gas, not the ~93,000 the sum suggested).
    if (support === "supported") {
      const tx: UnsignedTransaction = { chainId: this.#network.chainId, from: account, to: account, value: 0n, data: encodeBatchExecute(records.map(callOf)) };
      const estimate = await this.#wallet.estimateGas(tx).catch(() => null);
      if (estimate !== null) {
        gas = (estimate * (100n + BATCH_ESTIMATE_MARGIN_PERCENT)) / 100n;
        checks.push(c("batch_simulation", "pass", `The whole group was test-run through your account: about ${estimate} gas.`));
      } else {
        checks.push(c("batch_simulation", "warn", BATCH_NOT_TEST_RUN));
      }
    } else {
      checks.push(c("batch_simulation", "warn", "The group cannot be test-run before your wallet upgrades your account. Your wallet tests it before you confirm, and the fee here is only a rough guess."));
    }
    const feeBoundWei = gasPriceWei === null ? null : gas * gasPriceWei;

    // Balances per asset, less what earlier pages of the request still take.
    const assets = this.assetsOf(records);
    const less = (asset: string, v: bigint | null) => (v === null ? null : v - (reserved[asset] ?? 0n));
    const balances: Record<string, bigint | null> = { [ETH_ASSET]: less(ETH_ASSET, balanceWei) };
    for (const asset of Object.keys(assets)) {
      if (asset === ETH_ASSET) continue;
      const read = await this.#wallet
        .call({ to: asset as Address, data: encodeBalanceOf(account) })
        .then((d) => decodeUint256(d, "balance"))
        .catch(() => null);
      balances[asset] = less(asset, read);
    }
    const rows = records.map((r) => ({ id: r.id, spends: spendsOf(r) }));
    const feasible = checkFeasibility({ rows, balances, feeWei: feeBoundWei });
    const shortAt = feasible.rows.findIndex((r) => r.status === "short");
    const short = shortAt >= 0 ? feasible.rows[shortAt]! : undefined;
    const reservedNote = Object.values(reserved).some((v) => v > 0n) ? " after the groups of this request you already approved" : "";
    const firstShort = (asset: string) => {
      if (short?.asset !== asset) return "";
      const what = rows[shortAt]!.spends.find((x) => x.asset === asset)!;
      return ` Payment ${shortAt + 1} (${formatUnits(what.amount, assets[asset]!.decimals)} ${assets[asset]!.label}) is the first that cannot be paid; leave it out to send the others.`;
    };
    const total = (asset: string) => rows.reduce((sum, r) => sum + r.spends.filter((x) => x.asset === asset).reduce((a, x) => a + x.amount, 0n), 0n);

    const ethTotal = total(ETH_ASSET);
    const ethLeft = balances[ETH_ASSET] ?? null;
    if (ethLeft === null || feeBoundWei === null) {
      checks.push(c("batch_eth_total", "fail", "Could not read your ETH balance or the network fee for these payments together. Check your wallet's network connection, then try again."));
    } else if (!feasible.feeCovered || short?.asset === ETH_ASSET) {
      checks.push(
        c(
          "batch_eth_total",
          "fail",
          `Together these need about ${formatEther(ethTotal + feeBoundWei)} ETH including the network fee, but your account has ${formatEther(ethLeft)} ETH${reservedNote}.${firstShort(ETH_ASSET) || " Send fewer together or add ETH."}`,
        ),
      );
    } else {
      checks.push(c("batch_eth_total", "pass", `Your ETH balance covers ${formatEther(ethTotal)} ETH plus a network fee of about ${formatEther(feeBoundWei)} ETH at the current price.`));
    }
    for (const [asset, t] of Object.entries(assets)) {
      if (asset === ETH_ASSET) continue;
      const left = balances[asset] ?? null;
      const amount = `${formatUnits(total(asset), t.decimals)} ${t.label}`;
      if (left === null) {
        checks.push(c("batch_token_total", "fail", `Could not read your ${t.label} balance. Check your wallet's network connection, then try again.`));
      } else if (short?.asset === asset) {
        checks.push(c("batch_token_total", "fail", `Together these send ${amount}, but your account has ${formatUnits(left, t.decimals)} ${t.label}${reservedNote}.${firstShort(asset) || " Send fewer together."}`));
      } else {
        checks.push(c("batch_token_total", "pass", `Your balance covers ${amount} together.`));
      }
    }

    const multiplier = batchMultiplier(this.#policy().batchLimitMultiplier);
    const ethLimit = this.#policy().maxNativeTransferWei * multiplier;
    const limitFailures: string[] = [];
    const ethTransferred = records.reduce((sum, r) => sum + (r.intent.kind === "native_transfer" ? r.transaction.value : 0n), 0n);
    if (ethTransferred > ethLimit) limitFailures.push(`${formatEther(ethTransferred)} ETH is over the limit of ${formatEther(ethLimit)} ETH for one group`);

    const byToken = new Map<string, { token: Address; total: bigint; transferred: bigint; decimals: number; label: string; cap?: bigint }>();
    for (const r of records) {
      const out =
        r.intent.kind === "erc20_transfer"
          ? { token: r.intent.token, amount: BigInt(r.intent.amountRaw), transfer: true }
          : r.intent.kind === "uniswap_swap" && r.intent.tokenIn !== "ETH"
            ? { token: r.intent.tokenIn, amount: BigInt(swapMaxIn(r.intent)), transfer: false }
            : undefined;
      if (!out) continue;
      const key = out.token.toLowerCase();
      const listed = this.#rules.listedToken(out.token);
      const entry = byToken.get(key) ?? {
        token: out.token as Address,
        total: 0n,
        transferred: 0n,
        decimals: listed?.decimals ?? r.token?.decimals ?? 0,
        label: listed?.symbol ?? `the unlisted token ${out.token}`,
        ...(listed ? { cap: listed.maxTransferRaw * multiplier } : {}),
      };
      entry.total += out.amount;
      if (out.transfer) entry.transferred += out.amount;
      byToken.set(key, entry);
    }
    for (const t of byToken.values()) {
      // The group limit is for transfers; swaps have their own price and slippage checks.
      if (t.cap !== undefined && t.transferred > t.cap) limitFailures.push(`${formatUnits(t.transferred, t.decimals)} ${t.label} is over the limit of ${formatUnits(t.cap, t.decimals)} ${t.label} for one group`);
    }
    checks.push(
      limitFailures.length
        ? c("batch_limit", "fail", `Together these are over the limit for one group: ${limitFailures.join("; ")}. Send fewer payments together, or send them one at a time.`)
        : c("batch_limit", "pass", `Within the limit for one group (${multiplier} times the limit for one payment).`),
    );

    // The spending budgets (#108): the group as a whole, with the fee of its one transaction. A group
    // over a budget is refused as a whole, never sent in part.
    checks.push(...this.#budget.check(this.spendsTogether(records, feeBoundWei), "these"));

    const seen = new Set<string>();
    const duplicate = records.some((r) => {
      const key = `${r.transaction.to.toLowerCase()}|${r.transaction.value}|${r.transaction.data.toLowerCase()}`;
      if (seen.has(key)) return true;
      seen.add(key);
      return false;
    });
    checks.push(
      duplicate
        ? c("batch_duplicates", "fail", "Two payments in this group are exactly the same. If you really mean to pay twice, send them one at a time from their cards.")
        : c("batch_duplicates", "pass", "No payment appears twice."),
    );
    return { checks, feeBoundWei, balances };
  }

  /** How the card shows each asset a group spends: its symbol and decimals. */
  assetsOf(records: readonly ProposalRecord[]): Record<string, { label: string; decimals: number }> {
    const assets: Record<string, { label: string; decimals: number }> = { [ETH_ASSET]: { label: "ETH", decimals: 18 } };
    for (const r of records) {
      for (const s of spendsOf(r)) {
        if (assets[s.asset]) continue;
        const listed = this.#rules.listedToken(s.asset);
        assets[s.asset] = { label: listed?.symbol ?? `the unlisted token ${s.asset}`, decimals: listed?.decimals ?? r.token?.decimals ?? 0 };
      }
    }
    return assets;
  }
}

/**
 * Groups: what all payments together may send, as a multiple of the limit for one payment (ETH and
 * each listed token). An open question in the batch spec; 3 until the team decides. The policy's
 * batchLimitMultiplier overrides it; ../tests/action_tampering/spending_limits compares the choices.
 */
const BATCH_TOTAL_MULTIPLIER = 3n;

function batchMultiplier(setting: number | undefined): bigint {
  return setting !== undefined && Number.isInteger(setting) && setting >= 1 ? BigInt(setting) : BATCH_TOTAL_MULTIPLIER;
}

/**
 * Gas on top of the payments' own limits: the account's batch code. Plus the one-time upgrade when
 * MetaMask must first make the account a smart account. Measured on Sepolia: two ETH payments with
 * the upgrade used 82,497 gas, under 2 x 21,000 + 30,000 + 30,000.
 */
const BATCH_GAS_OVERHEAD = 30_000n;

/** The signed EIP-7702 upgrade on Sepolia needs about 58,900 gas. */
const BATCH_UPGRADE_GAS = 60_000n;

/** Margin on a test-run of the whole group: state can change before it is mined. */
const BATCH_ESTIMATE_MARGIN_PERCENT = 20n;

/**
 * What one payment takes from the account, per feasibility asset: its ETH value, and the tokens a
 * transfer sends or a swap may spend at most. An approval takes nothing.
 */
export function spendsOf(record: ProposalRecord): FeasibilitySpend[] {
  const out: FeasibilitySpend[] = [];
  if (record.transaction.value > 0n) out.push({ asset: ETH_ASSET, amount: record.transaction.value });
  const i = record.intent;
  if (i.kind === "erc20_transfer") out.push({ asset: i.token.toLowerCase(), amount: BigInt(i.amountRaw) });
  else if (i.kind === "uniswap_swap" && i.tokenIn !== "ETH") out.push({ asset: i.tokenIn.toLowerCase(), amount: BigInt(swapMaxIn(i)) });
  return out;
}

/** One payment as a call in the group's single transaction. */
export function callOf(record: ProposalRecord): BatchCall {
  return { to: record.transaction.to, value: record.transaction.value, data: record.transaction.data };
}
