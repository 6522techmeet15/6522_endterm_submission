import { describe, expect, it } from "vitest";
import { SwapChecks } from "../../../packages/core/controller/proposal-checks/swap-checks.js";
import type { ChainReads } from "../../../packages/core/controller/proposal-checks/chain-reads.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const UNISWAP = { factory: "0x1", router: "0x2", quoter: "0x3", weth: "0x4", feeTiers: [3000] };

function checks(held: string[]): SwapChecks {
  return new SwapChecks({
    chainReads: { heldAssets: async () => held } as unknown as ChainReads,
    network: NETWORKS.anvil,
    tokens: new TokenRegistry([{ symbol: "USDC", address: USDC, decimals: 6, maxTransfer: "1000" }]),
    uniswap: UNISWAP,
  } as never);
}

const payReason = (r: Awaited<ReturnType<SwapChecks["evaluateSwap"]>>) => (r.kind === "clarification" ? r.reasons.find((x) => x.field === "pay") : undefined);

describe("a swap that names nothing to pay with (\"buy 1 ETH\")", () => {
  it("offers the assets the wallet holds, less the one bought, as answers", async () => {
    const out = await checks(["ETH", "USDC"]).evaluateSwap({ tokenOut: "ETH", amountOut: "1" }, 0, { user: true });
    expect(payReason(out)?.choices).toEqual([{ label: "USDC", reply: "USDC" }]);
  });

  it("offers nothing when the wallet holds nothing else", async () => {
    const out = await checks(["ETH"]).evaluateSwap({ tokenOut: "ETH", amountOut: "1" }, 0, { user: true });
    expect(payReason(out)).toBeDefined();
    expect(payReason(out)?.choices).toBeUndefined();
  });
});
