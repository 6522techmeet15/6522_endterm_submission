import type { Address } from "../../wallet/types.js";
import type { KnownAddresses } from "../known-addresses.js";
import type { NetworkConfig } from "../../../shared/config/networks.js";
import { swapMaxIn } from "../../intent/swap.js";
import type { AddressBook } from "../../permissions/address-book.js";
import type { SpendingPolicy } from "../../permissions/policy.js";
import {
  c,
  runOfflineChecks,
  runOnlineChecks,
  type CheckResult,
  type OnlineState,
} from "../../validation/checks.js";
import { swapPriceCheck, swapTokenInChecks } from "../../validation/swap-checks.js";
import { runRevokeOfflineChecks, runRevokeOnlineChecks } from "../../validation/revoke-checks.js";
import type { UniswapConfig } from "../../../shared/config/uniswap.js";
import type { ProposalRecord } from "../proposal-store.js";
import { ProposalRules } from "../rules.js";
import { PAIRED_ALLOWANCE, PAIRED_SWAP_NOT_TESTED } from "../messages.js";
import { ChainReads } from "./chain-reads.js";
import { TransferChecks } from "./transfer-checks.js";
import { SwapChecks } from "./swap-checks.js";

export interface FinalChecksOptions {
  /** The address-poisoning check's reference: contacts, own account, past payees (known-addresses.ts). */
  readonly known: KnownAddresses;
  readonly addressBook: AddressBook;
  readonly chainReads: ChainReads;
  readonly network: NetworkConfig;
  readonly policy: () => SpendingPolicy;
  readonly rules: ProposalRules;
  readonly swapChecks: SwapChecks;
  readonly transferChecks: TransferChecks;
  readonly uniswap: UniswapConfig | undefined;
}

/**
 * Every check again, against fresh chain state, right before anything is sent (#102): the same for a
 * single transaction and for each payment in a batch. Transfers, revokes, approvals and swaps each get
 * their own checks; a dollar amount's price must still hold. Changes nothing.
 */
export class FinalChecks {
  readonly #known: KnownAddresses;
  readonly #chainReads: ChainReads;
  readonly #network: NetworkConfig;
  readonly #policy: () => SpendingPolicy;
  readonly #rules: ProposalRules;
  readonly #swapChecks: SwapChecks;
  readonly #transferChecks: TransferChecks;
  readonly #uniswap: UniswapConfig | undefined;

  constructor(options: FinalChecksOptions) {
    this.#known = options.known;
    this.#chainReads = options.chainReads;
    this.#network = options.network;
    this.#policy = options.policy;
    this.#rules = options.rules;
    this.#swapChecks = options.swapChecks;
    this.#transferChecks = options.transferChecks;
    this.#uniswap = options.uniswap;
  }

  /**
   * Every check again against fresh chain state, as run right before sending: the same for a single
   * transaction and for each payment in a batch. Changes nothing.
   */
  async finalChecks(record: ProposalRecord, pairedAllowance?: bigint): Promise<{ state: OnlineState; checks: CheckResult[] }> {
    const tx = record.transaction;
    const state = await this.#chainReads.onlineState(tx, undefined, record.id);
    const intent = record.intent;
    let checks: CheckResult[];
    if (intent.kind === "erc20_revoke") {
      // The allowance is read again: if it is already zero there is nothing to send a fee for.
      const revokeState = await this.#chainReads.revokeOnlineState(intent, state.account, state.inFlight, { verifyContract: true, decimals: record.token?.decimals });
      checks = [
        ...runRevokeOfflineChecks(intent, this.#policy(), { configuredChainId: this.#network.chainId, token: this.#transferChecks.tokenTrustContext(intent.token) }),
        ...runOnlineChecks(tx, state),
        ...runRevokeOnlineChecks(revokeState),
      ];
    } else if (intent.kind === "erc20_approve") {
      checks = [...this.#swapChecks.approveOfflineChecks(intent), ...runOnlineChecks(tx, state)];
    } else if (intent.kind === "uniswap_swap") {
      // Fresh quote from the same pool: a minimum no longer reached (exact input) or a maximum
      // no longer enough (exact output) is refused here.
      const amountIn = BigInt(swapMaxIn(intent));
      const pool = this.#uniswap ? this.#swapChecks.poolTokens(this.#uniswap, intent) : null;
      const freshQuote =
        !this.#uniswap || !pool
          ? null
          : intent.mode === "exact_output"
            ? await this.#chainReads.quoteIn(this.#uniswap, pool, BigInt(intent.amountOutRaw), intent.fee)
            : await this.#chainReads.quote(this.#uniswap, pool, amountIn, intent.fee);
      // A token swap also needs the tokens and the router's permission to still be there.
      const tokenIn = intent.tokenIn === "ETH" ? undefined : this.#rules.listedToken(intent.tokenIn);
      // In a group with its own approval, the router's permission arrives just before the swap in
      // the same transaction: count it, and the swap cannot be test-run on its own (MetaMask tests
      // the whole group).
      const paired = pairedAllowance !== undefined;
      let tokenInChecks: CheckResult[] = [];
      if (intent.tokenIn !== "ETH" && this.#uniswap) {
        const [balance, allowance] = await this.#chainReads.tokenInState(intent.tokenIn as Address, state.account, this.#uniswap);
        tokenInChecks = paired
          ? swapTokenInChecks(balance, allowance === null ? null : allowance > pairedAllowance ? allowance : pairedAllowance, amountIn, tokenIn).map((x) =>
              x.id === "swap_allowance" && x.status !== "fail" ? c("swap_allowance", "pass", PAIRED_ALLOWANCE) : x,
            )
          : swapTokenInChecks(balance, allowance, amountIn, tokenIn);
      }
      // The approved gas limit is what will be sent: the balance must cover it, and a swap that now
      // needs more gas than that would revert and only cost the user the fee.
      const limit = tx.gasLimit;
      const needsMoreGas = state.gasEstimate !== null && limit !== undefined && state.gasEstimate > limit;
      const gasEstimate = paired && limit !== undefined ? limit : state.gasEstimate !== null && limit !== undefined ? limit : state.gasEstimate;
      checks = [
        ...this.#swapChecks.swapOfflineChecks(intent),
        ...runOnlineChecks(tx, { ...state, gasEstimate }).map((x) => (paired && x.id === "gas_estimate" ? c("gas_estimate", "warn", PAIRED_SWAP_NOT_TESTED) : x)),
        ...(needsMoreGas
          ? [c("gas_estimate", "fail", `The swap now needs more gas (${state.gasEstimate}) than the limit you approved (${limit}), so it was stopped and nothing was sent. Ask the assistant to propose the swap again.`)]
          : []),
        ...tokenInChecks,
        swapPriceCheck(freshQuote, intent, { tokenIn: this.#swapChecks.swapAsset(intent.tokenIn), tokenOut: this.#swapChecks.swapAsset(intent.tokenOut) }),
        ...(record.conversion ? [await this.#chainReads.priceStillHolds(record.conversion)] : []),
      ];
    } else {
      const tokenState =
        intent.kind === "erc20_transfer"
          ? await this.#chainReads.tokenOnlineState(intent, state.account, { verifyContract: true, decimals: record.token?.decimals, inFlight: state.inFlight })
          : undefined;
      checks = [
        ...runOfflineChecks(intent, this.#policy(), {
          configuredChainId: this.#network.chainId,
          ...(record.recipientSource === "address_book" || record.recipientSource === "literal_address" || record.recipientSource === "ens" ? { recipientSource: record.recipientSource } : {}),
          ...this.#known.lookalikeContext(intent.recipient, state.account),
          ...this.#transferChecks.tokenPolicyContext(intent),
        }),
        ...runOnlineChecks(tx, state, tokenState),
        ...(record.conversion ? [await this.#chainReads.priceStillHolds(record.conversion)] : []),
        ...(record.ens ? [await this.#chainReads.ensStillResolves(record.ens, intent.recipient)] : []),
      ];
    }
    return { state, checks };
  }
}
