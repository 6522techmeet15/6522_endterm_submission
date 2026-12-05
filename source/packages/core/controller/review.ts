import { formatEther, formatUnits, getAddress } from "ethers";
import type { Address, UnsignedTransaction } from "../wallet/types.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { formatRate, formatUsdCents } from "../pricing/eth-usd.js";
import type { Erc20ApproveIntent } from "../intent/approve.js";
import type { SwapIntent } from "../intent/swap.js";
import type { TokenRegistry } from "../permissions/token-registry.js";
import { sanitizeUntrustedText, UNLIMITED_ALLOWANCE_THRESHOLD } from "../tokens/erc20.js";
import { hasFailure } from "../validation/checks.js";
import { formatBps } from "../validation/swap-checks.js";
import type {
  ProposalConversion,
  ProposalRecord,
  ProposalTokenSnapshot,
} from "./proposal-store.js";
import type {
  TokenReviewInfo,
  SwapSideInfo,
  SwapReviewCommon,
  SwapReviewInfo,
  ApprovalReviewInfo,
  RevokeReviewInfo,
  TransferReview,
  ConversionReviewInfo,
} from "./types.js";
import type { ProposalRules } from "./rules.js";

/** Significant digits of a swap's `price`: enough to read a rate, too few to work an amount back from the pool's slippage. */
const PRICE_DIGITS = 6;

/**
 * How much of one token `outRaw` per one whole token of `inRaw` (both in raw units), as a decimal rounded to
 * PRICE_DIGITS significant digits ("2950.12", "0.000338983"). Undefined when either side is zero or the rate
 * is below 1e-36.
 */
export function unitPrice(outRaw: bigint, outDecimals: number, inRaw: bigint, inDecimals: number): string | undefined {
  if (outRaw <= 0n || inRaw <= 0n) return undefined;
  const SCALE = 36;
  const scaled = (outRaw * 10n ** BigInt(inDecimals + SCALE)) / (inRaw * 10n ** BigInt(outDecimals));
  if (scaled === 0n) return undefined;
  const step = 10n ** BigInt(Math.max(0, scaled.toString().length - PRICE_DIGITS));
  const rounded = ((scaled + step / 2n) / step) * step;
  return formatUnits(rounded, SCALE).replace(/\.0$/, "");
}

export interface ReviewBuilderOptions {
  readonly network: NetworkConfig;
  readonly tokens: TokenRegistry;
  readonly rules: ProposalRules;
  readonly now: () => number;
}

/**
 * Turns a stored proposal into the review the page shows (#102). Token labels come from the trusted
 * list, never from the contract; the review also says what the user must still do (ticks, token
 * acknowledgement, first-payment wait). Read-only: never writes a record.
 */
export class ReviewBuilder {
  readonly #network: NetworkConfig;
  readonly #tokens: TokenRegistry;
  readonly #rules: ProposalRules;
  readonly #now: () => number;

  constructor(options: ReviewBuilderOptions) {
    this.#network = options.network;
    this.#tokens = options.tokens;
    this.#rules = options.rules;
    this.#now = options.now;
  }

  toReview(record: ProposalRecord): TransferReview {
    const tx = record.transaction;
    const intent = record.intent;
    const token = this.tokenReview(intent, record.token, record.tokenTransferEvent);
    const swap = intent.kind === "uniswap_swap" ? this.swapReview(intent, tx, record.swapOutput) : undefined;
    const approval = intent.kind === "erc20_approve" ? this.approvalReview(intent, tx) : undefined;
    const revoke = this.#revokeReview(record, token);
    const needsTokenAcknowledgement = record.state === "awaiting_user_approval" && this.#rules.needsTokenAcknowledgement(record);
    return {
      proposalId: record.id,
      state: record.state,
      kind: intent.kind,
      ...(revoke ? { revoke } : {}),
      createdAt: new Date(record.createdAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
      sender: tx.from,
      // For a token transfer `tx.to` is the token contract and for a swap the router; the real
      // recipient is inside the call data (for a swap, always the sender; for an approval or a
      // revoke, the spender).
      recipient:
        intent.kind === "erc20_transfer"
          ? (intent.recipient as Address)
          : intent.kind === "erc20_revoke"
            ? (intent.spender as Address)
            : intent.kind === "uniswap_swap"
            ? tx.from
            : approval
              ? approval.spender
              : tx.to,
      ...(record.recipientName !== undefined ? { recipientName: record.recipientName } : {}),
      recipientSource: record.recipientSource,
      provenance: record.provenance,
      ...(record.asked !== undefined ? { asked: record.asked } : {}),
      ...(record.pastedRequest !== undefined ? { pastedRequest: record.pastedRequest } : {}),
      requiredConfirmations: record.confirmations,
      intentLayerVersion: record.intentLayerVersion,
      amountWei: tx.value.toString(),
      amountEth: formatEther(tx.value),
      ...(token ? { token } : {}),
      ...(record.conversion ? { conversion: conversionReview(record.conversion) } : {}),
      ...(record.ens ? { ens: { name: record.ens.name, network: record.ens.network, registry: record.ens.registry, resolver: record.ens.resolver } } : {}),
      ...(swap ? { swap } : {}),
      ...(approval ? { approval } : {}),
      ...(record.automation
        ? {
            execution: {
              mode: record.automation.mode,
              reasons: record.automation.reasons,
              checks: record.automation.checks,
              ...(record.automation.periodAmount !== undefined ? { periodAmount: record.automation.periodAmount } : {}),
              ...(record.automation.availableBefore !== undefined ? { availableBefore: record.automation.availableBefore } : {}),
              ...(record.heldForUser ? { heldForUser: record.heldForUser.reason } : {}),
              ...(record.payAt !== undefined ? { payAt: record.payAt } : {}),
            },
          }
        : {}),
      chainId: tx.chainId,
      networkName: tx.chainId === this.#network.chainId ? this.#network.name : `Unknown chain ${tx.chainId}`,
      ...(tx.gasLimit !== undefined ? { gasLimit: tx.gasLimit.toString() } : {}),
      ...(record.estimatedFeeWei !== null
        ? { estimatedFeeWei: record.estimatedFeeWei.toString(), estimatedFeeEth: formatEther(record.estimatedFeeWei) }
        : {}),
      checks: record.checks,
      needsTokenAcknowledgement,
      // The review describes the intent; it may only be acted on while the stored transaction is that intent.
      canProceed:
        record.state === "awaiting_user_approval" &&
        !hasFailure(record.checks) &&
        this.#now() <= record.expiresAt &&
        !needsTokenAcknowledgement &&
        this.#rules.transactionIntact(record),
      onlyInGroup: record.pairedSwapId !== undefined || record.pairedApprovalId !== undefined,
      ...(record.pairedSwapId ?? record.pairedApprovalId ? { pairedProposalId: (record.pairedSwapId ?? record.pairedApprovalId) as string } : {}),
      digest: record.digest,
      firstTimeRecipient: this.#rules.isFirstPayment(record),
      ...(record.intent.reason !== undefined ? { untrustedAgentNote: record.intent.reason } : {}),
      ...(record.txHash ? { txHash: record.txHash } : {}),
      ...(record.receipt
        ? { receipt: { status: record.receipt.status, blockNumber: record.receipt.blockNumber.toString(), gasUsed: record.receipt.gasUsed.toString() } }
        : {}),
      ...(record.error ? { error: record.error } : {}),
      warnings: [...record.warnings],
      history: record.history.map((h) => ({ ...h, at: new Date(h.at).toISOString() })),
    };
  }

  /**
   * Token details for display. Label, name, decimals and cap of a listed token come from the
   * trusted list. For any other token the label is null and the contract's own text is passed on
   * only as sanitised `untrusted*` fields.
   */
  tokenReview(intent: ProposalRecord["intent"], snapshot: ProposalTokenSnapshot | undefined, transferEvent?: ProposalRecord["tokenTransferEvent"]): TokenReviewInfo | undefined {
    if (intent.kind !== "erc20_transfer" && intent.kind !== "erc20_revoke") return undefined;
    const address = intent.token as Address;
    const listed = this.#tokens.resolve(address);
    const event = transferEvent !== undefined ? { transferEvent } : {};
    // A revoke moves no tokens; its allowance is described in `revoke`, not here.
    const amountRaw = intent.kind === "erc20_transfer" ? intent.amountRaw : "0";
    if (listed.status === "listed") {
      const t = listed.token;
      return {
        address: t.address,
        trusted: true,
        symbol: t.symbol,
        name: t.name ?? null,
        decimals: t.decimals,
        amountRaw,
        amount: formatUnits(amountRaw, t.decimals),
        ...(intent.kind === "erc20_transfer" ? { maxTransfer: formatUnits(t.maxTransferRaw, t.decimals) } : {}),
        ...event,
      };
    }
    const decimals = snapshot && Number.isInteger(snapshot.decimals) && snapshot.decimals >= 0 && snapshot.decimals <= 36 ? snapshot.decimals : 0;
    return {
      address,
      trusted: false,
      symbol: null,
      name: null,
      ...(typeof snapshot?.untrustedSymbol === "string" ? { untrustedSymbol: contractTextForReview(snapshot.untrustedSymbol) } : {}),
      ...(typeof snapshot?.untrustedName === "string" ? { untrustedName: contractTextForReview(snapshot.untrustedName) } : {}),
      decimals,
      amountRaw,
      amount: formatUnits(amountRaw, decimals),
      ...event,
    };
  }

  /** Swap details for display. Token label, name and decimals come from the trusted list. */
  swapReview(intent: SwapIntent, tx: UnsignedTransaction, output?: ProposalRecord["swapOutput"]): SwapReviewInfo {
    const tokenIn = this.#swapSide(intent.tokenIn);
    const tokenOut = this.#swapSide(intent.tokenOut);
    const fmtIn = (raw: string) => formatUnits(raw, tokenIn.decimals);
    const fmtOut = (raw: string) => formatUnits(raw, tokenOut.decimals);
    // The quote's rate, out per one in: the quoted output for an exact input, or the exact output for the quoted input.
    const [outRaw, inRaw] =
      intent.mode === "exact_input" ? [intent.quotedAmountOutRaw, intent.amountInRaw] : [intent.amountOutRaw, intent.quotedAmountInRaw];
    const price = unitPrice(BigInt(outRaw), tokenOut.decimals, BigInt(inRaw), tokenIn.decimals);
    const common: SwapReviewCommon = {
      ...(price !== undefined ? { price, priceUnit: `${tokenOut.symbol ?? "tokens"} per ${tokenIn.symbol ?? "token"}` } : {}),
      tokenIn,
      tokenOut,
      slippageBps: intent.slippageBps,
      slippage: formatBps(intent.slippageBps),
      poolFee: `${intent.fee / 10_000}%`,
      // What is signed: the router the transaction calls, and the sender, who gets the output.
      router: tx.to,
      recipient: tx.from,
      deadline: new Date(intent.deadline * 1000).toISOString(),
      ...(output
        ? { outputEvent: output.event, ...(output.receivedRaw !== undefined ? { receivedRaw: output.receivedRaw, received: fmtOut(output.receivedRaw) } : {}) }
        : {}),
    };
    return intent.mode === "exact_input"
      ? {
          ...common,
          mode: "exact_input",
          amountInRaw: intent.amountInRaw,
          amountIn: fmtIn(intent.amountInRaw),
          quotedAmountOutRaw: intent.quotedAmountOutRaw,
          quotedAmountOut: fmtOut(intent.quotedAmountOutRaw),
          minAmountOutRaw: intent.minAmountOutRaw,
          minAmountOut: fmtOut(intent.minAmountOutRaw),
        }
      : {
          ...common,
          mode: "exact_output",
          amountOutRaw: intent.amountOutRaw,
          amountOut: fmtOut(intent.amountOutRaw),
          quotedAmountInRaw: intent.quotedAmountInRaw,
          quotedAmountIn: fmtIn(intent.quotedAmountInRaw),
          maxAmountInRaw: intent.maxAmountInRaw,
          maxAmountIn: fmtIn(intent.maxAmountInRaw),
        };
  }

  /** One side of a swap for display. A token's label, name and decimals come from the trusted list. */
  #swapSide(side: string): SwapSideInfo {
    if (side === "ETH") return { native: true, address: null, trusted: true, symbol: "ETH", name: this.#network.currencySymbol, decimals: 18 };
    const listed = this.#rules.listedToken(side);
    return {
      native: false,
      address: side as Address,
      trusted: listed !== undefined,
      symbol: listed?.symbol ?? null,
      name: listed?.name ?? null,
      decimals: listed?.decimals ?? 0,
    };
  }

  /** Approval details for display. The spender is decoded from the call data the user signs. */
  approvalReview(intent: Erc20ApproveIntent, tx: UnsignedTransaction): ApprovalReviewInfo {
    const listed = this.#rules.listedToken(intent.token);
    const decimals = listed?.decimals ?? 0;
    // approve(address,uint256): the spender is the first argument, bytes 4..36 of the call data.
    const spender = /^0x[0-9a-fA-F]{136}$/.test(tx.data) ? (getAddress(`0x${tx.data.slice(34, 74)}`) as Address) : (intent.spender as Address);
    return {
      token: { address: intent.token as Address, trusted: listed !== undefined, symbol: listed?.symbol ?? null, name: listed?.name ?? null, decimals },
      spender,
      amountRaw: intent.amountRaw,
      amount: formatUnits(intent.amountRaw, decimals),
      forSwapTokenOut: this.#swapSide(intent.forSwap.tokenOut).symbol,
      mayLeaveAllowance: intent.forSwap.mode === "exact_output",
      next: "Once this approval is confirmed, call propose_swap again with the same tokens and amount to propose the swap itself.",
    };
  }

  /** The allowance a revoke removes. Decimals come from the trusted list, or the stored snapshot for an unlisted token. */
  #revokeReview(record: ProposalRecord, token: TokenReviewInfo | undefined): RevokeReviewInfo | undefined {
    const intent = record.intent;
    if (intent.kind !== "erc20_revoke") return undefined;
    const raw = record.allowanceRawAtProposal ?? 0n;
    const unlimited = raw >= UNLIMITED_ALLOWANCE_THRESHOLD;
    return {
      spender: intent.spender as Address,
      ...(record.recipientName !== undefined ? { spenderName: record.recipientName } : {}),
      ...(record.spenderType !== undefined ? { spenderType: record.spenderType } : {}),
      allowanceRaw: raw.toString(),
      allowance: unlimited ? "unlimited" : formatUnits(raw, token?.decimals ?? 0),
      unlimited,
      ...(record.revokeResult !== undefined ? { result: record.revokeResult } : {}),
    };
  }
}

/**
 * A contract's own symbol or name as shown next to the app's wording in a review. Beyond the
 * usual sanitising, quotes, brackets and other punctuation become "?", so the text cannot close
 * the quotation it is shown in or add words such as "(verified)".
 */
function contractTextForReview(text: string): string {
  return sanitizeUntrustedText(text).replace(/[^A-Za-z0-9 ._?…-]/g, "?");
}

function conversionReview(conv: ProposalConversion): ConversionReviewInfo {
  return {
    usd: formatUsdCents(BigInt(conv.usdCents)),
    usdCents: conv.usdCents,
    rate: formatRate({ answer: BigInt(conv.answer), decimals: conv.decimals }),
    answer: conv.answer,
    decimals: conv.decimals,
    roundId: conv.roundId,
    updatedAt: new Date(conv.updatedAt * 1000).toISOString(),
    feed: conv.feed,
    label: conv.label,
    roundedUp: true,
  };
}
