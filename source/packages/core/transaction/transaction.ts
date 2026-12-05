import type { Erc20RevokeIntent, Erc20TransferIntent, NativeTransferIntent, TransferIntent } from "../intent/transfer.js";
import type { Address, UnsignedTransaction } from "../wallet/types.js";
import { encodeApprove, encodeRevoke, encodeTransfer } from "../tokens/erc20.js";
import type { Erc20ApproveIntent } from "../intent/approve.js";
import type { SwapIntent } from "../intent/swap.js";
import { encodeSwapExactInputSingle, encodeSwapExactOutputSingle } from "../swap/uniswap.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";

export function buildNativeTransfer(
  intent: NativeTransferIntent,
  sender: `0x${string}`,
): UnsignedTransaction {
  return {
    chainId: intent.chainId,
    from: sender,
    to: intent.recipient as `0x${string}`,
    value: BigInt(intent.amountWei),
    data: "0x",
  };
}

/** ERC-20 transfer: a call to the token contract that carries no ETH. */
export function buildErc20Transfer(intent: Erc20TransferIntent, sender: Address): UnsignedTransaction {
  return {
    chainId: intent.chainId,
    from: sender,
    to: intent.token as Address,
    value: 0n,
    data: encodeTransfer(intent.recipient as Address, BigInt(intent.amountRaw)),
  };
}

/** ERC-20 revoke: `approve(spender, 0)` on the token contract, carrying no ETH. */
export function buildErc20Revoke(intent: Erc20RevokeIntent, sender: Address): UnsignedTransaction {
  return {
    chainId: intent.chainId,
    from: sender,
    to: intent.token as Address,
    value: 0n,
    data: encodeRevoke(intent.spender as Address),
  };
}

/** The one place an intent becomes a transaction, so proposal and execution can never disagree. */
export function buildTransfer(intent: TransferIntent, sender: Address): UnsignedTransaction {
  return intent.kind === "erc20_transfer" ? buildErc20Transfer(intent, sender) : buildNativeTransfer(intent, sender);
}

/**
 * Uniswap swap through the trusted router, exact input or exact output. The output always reaches `sender`:
 * - ETH in: the transaction carries the ETH, which the router wraps itself (no approval needed).
 * - Token in: no ETH; the router takes the token under an exact approval made beforehand.
 * - ETH out: the router receives WETH, then `unwrapWETH9(min, sender)` pays the sender in ETH.
 */
export function buildSwap(intent: SwapIntent, sender: Address, uniswap: Pick<UniswapConfig, "router" | "weth">): UnsignedTransaction {
  const router = uniswap.router as Address;
  const weth = uniswap.weth as Address;
  const ethIn = intent.tokenIn === "ETH";
  const ethOut = intent.tokenOut === "ETH";
  const pool = {
    tokenIn: ethIn ? weth : (intent.tokenIn as Address),
    tokenOut: ethOut ? weth : (intent.tokenOut as Address),
    fee: intent.fee,
    recipient: ethOut ? router : sender,
    deadline: BigInt(intent.deadline),
    ...(ethOut ? { unwrapWethTo: sender } : {}),
  };
  if (intent.mode === "exact_output") {
    // ETH in: send the maximum; the router wraps what it needs and refundETH returns the rest.
    const max = BigInt(intent.maxAmountInRaw);
    return {
      chainId: intent.chainId,
      from: sender,
      to: router,
      value: ethIn ? max : 0n,
      data: encodeSwapExactOutputSingle({ ...pool, amountOut: BigInt(intent.amountOutRaw), amountInMaximum: max, ...(ethIn ? { refundEth: true } : {}) }),
    };
  }
  const amountIn = BigInt(intent.amountInRaw);
  return {
    chainId: intent.chainId,
    from: sender,
    to: router,
    value: ethIn ? amountIn : 0n,
    data: encodeSwapExactInputSingle({ ...pool, amountIn, amountOutMinimum: BigInt(intent.minAmountOutRaw) }),
  };
}

/**
 * `approve(router, amount)` on the token. The spender comes from the app's config, never from the
 * stored intent, so a stored approval for anyone else does not rebuild to the same transaction.
 */
export function buildErc20Approve(intent: Erc20ApproveIntent, sender: Address, uniswap: Pick<UniswapConfig, "router">): UnsignedTransaction {
  return {
    chainId: intent.chainId,
    from: sender,
    to: intent.token as Address,
    value: 0n,
    data: encodeApprove(uniswap.router as Address, BigInt(intent.amountRaw)),
  };
}
