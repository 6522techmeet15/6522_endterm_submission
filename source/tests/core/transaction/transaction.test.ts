import { getAddress, Interface } from "ethers";
import { describe, expect, it } from "vitest";
import { encodeApprove, encodeTransfer } from "../../../packages/core/tokens/erc20.js";
import { buildErc20Approve, buildNativeTransfer, buildSwap, buildTransfer } from "../../../packages/core/transaction/transaction.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TOKEN = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";

describe("transaction builders", () => {
  it("builds an unsigned native ETH transfer", () => {
    const intent = { schemaVersion: "1.0", kind: "native_transfer", chainId: 31337, recipient: RAHUL, amountWei: "1" } as const;
    const tx = buildNativeTransfer(intent, SENDER);
    expect(tx).toEqual({ chainId: 31337, from: SENDER, to: RAHUL, value: 1n, data: "0x" });
    expect(buildTransfer(intent, SENDER)).toEqual(tx);
  });

  it("builds an ERC-20 transfer as a call to the token contract with no ETH value", () => {
    const tx = buildTransfer(
      { schemaVersion: "1.0", kind: "erc20_transfer", chainId: 31337, recipient: RAHUL, token: TOKEN, amountRaw: "12500000", tokenTrust: "listed" },
      SENDER,
    );
    expect(tx).toEqual({ chainId: 31337, from: SENDER, to: TOKEN, value: 0n, data: encodeTransfer(RAHUL, 12_500_000n) });
  });
});

describe("swap and approval builders", () => {
  const UNI = { router: "0xcA8b49076D1A8039599e24979abf819af784c27a", weth: "0x95bD8D42f30351685e96C62EDdc0d0613bf9a87A" };
  const swap = {
    schemaVersion: "1.0",
    kind: "uniswap_swap",
    mode: "exact_input",
    chainId: 31337,
    fee: 3000,
    quotedAmountOutRaw: "1000",
    slippageBps: 50,
    minAmountOutRaw: "995",
    deadline: 1_900_000_000,
  } as const;
  const router = new Interface([
    "function multicall(uint256 deadline, bytes[] data)",
    "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)",
    "function unwrapWETH9(uint256 amountMinimum, address recipient)",
    "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params)",
    "function refundETH()",
  ]);
  const calls = (data: string) => router.decodeFunctionData("multicall", data).data as string[];

  it("ETH -> token sends the ETH to the router and pays the token to the sender", () => {
    const tx = buildSwap({ ...swap, tokenIn: "ETH", tokenOut: TOKEN, amountInRaw: "7" }, SENDER, UNI);
    expect(tx).toMatchObject({ to: UNI.router, value: 7n });
    const p = router.decodeFunctionData("exactInputSingle", calls(tx.data)[0]!)[0].toObject();
    expect(p).toMatchObject({ tokenIn: UNI.weth, tokenOut: getAddress(TOKEN), recipient: getAddress(SENDER) });
  });

  it("token -> token carries no ETH and pays the sender", () => {
    const tx = buildSwap({ ...swap, tokenIn: TOKEN, tokenOut: UNI.weth, amountInRaw: "7" }, SENDER, UNI);
    expect(tx).toMatchObject({ to: UNI.router, value: 0n });
    expect(calls(tx.data)).toHaveLength(1);
    expect(router.decodeFunctionData("exactInputSingle", calls(tx.data)[0]!)[0].recipient).toBe(getAddress(SENDER));
  });

  it("token -> ETH swaps into WETH kept by the router, then unwraps the minimum to the sender", () => {
    const tx = buildSwap({ ...swap, tokenIn: TOKEN, tokenOut: "ETH", amountInRaw: "7" }, SENDER, UNI);
    expect(tx).toMatchObject({ to: UNI.router, value: 0n });
    const [first, second] = calls(tx.data);
    expect(router.decodeFunctionData("exactInputSingle", first!)[0].toObject()).toMatchObject({ tokenOut: UNI.weth, recipient: UNI.router, amountOutMinimum: 995n });
    expect(router.decodeFunctionData("unwrapWETH9", second!).toObject()).toMatchObject({ amountMinimum: 995n, recipient: getAddress(SENDER) });
  });

  const buy = {
    schemaVersion: "1.0",
    kind: "uniswap_swap",
    mode: "exact_output",
    chainId: 31337,
    fee: 3000,
    amountOutRaw: "1000",
    quotedAmountInRaw: "7",
    slippageBps: 50,
    maxAmountInRaw: "8",
    deadline: 1_900_000_000,
  } as const;

  it("exact output, ETH in: carries the maximum, pays exactly amountOut to the sender, refunds the rest", () => {
    const tx = buildSwap({ ...buy, tokenIn: "ETH", tokenOut: TOKEN }, SENDER, UNI);
    expect(tx).toMatchObject({ to: UNI.router, value: 8n });
    const [swapCall, refund] = calls(tx.data);
    expect(router.decodeFunctionData("exactOutputSingle", swapCall!)[0].toObject()).toMatchObject({
      tokenIn: UNI.weth,
      recipient: getAddress(SENDER),
      amountOut: 1000n,
      amountInMaximum: 8n,
    });
    expect(router.parseTransaction({ data: refund! })?.name).toBe("refundETH");
  });

  it("exact output, token in: no ETH and no refund call", () => {
    const tx = buildSwap({ ...buy, tokenIn: TOKEN, tokenOut: UNI.weth }, SENDER, UNI);
    expect(tx).toMatchObject({ value: 0n });
    expect(calls(tx.data)).toHaveLength(1);
  });

  it("exact output, ETH out: WETH to the router, then exactly amountOut unwrapped to the sender", () => {
    const [swapCall, unwrap] = calls(buildSwap({ ...buy, tokenIn: TOKEN, tokenOut: "ETH" }, SENDER, UNI).data);
    expect(router.decodeFunctionData("exactOutputSingle", swapCall!)[0].toObject()).toMatchObject({ tokenOut: UNI.weth, recipient: UNI.router });
    expect(router.decodeFunctionData("unwrapWETH9", unwrap!).toObject()).toMatchObject({ amountMinimum: 1000n, recipient: getAddress(SENDER) });
  });

  it("an approval goes to the token, for the configured router, whatever the stored spender says", () => {
    const intent = { schemaVersion: "1.0", kind: "erc20_approve", chainId: 31337, token: TOKEN, spender: RAHUL, amountRaw: "12500000", forSwap: { tokenOut: "ETH" } } as const;
    expect(buildErc20Approve(intent, SENDER, UNI)).toEqual({ chainId: 31337, from: SENDER, to: TOKEN, value: 0n, data: encodeApprove(UNI.router as `0x${string}`, 12_500_000n) });
  });
});
