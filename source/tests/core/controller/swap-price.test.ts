import { describe, expect, it } from "vitest";
import { unitPrice } from "../../../packages/core/controller/review.js";

/** A swap's `price`: how much tokenOut one tokenIn buys at the quote, the rate a "what's the swap rate" question needs. */
describe("unitPrice", () => {
  const ETH = 10n ** 18n;
  const USDC = 10n ** 6n;

  it("is out per one in, whatever amount was quoted", () => {
    expect(unitPrice(2950_120000n, 6, ETH, 18)).toBe("2950.12"); // 1 ETH -> 2950.12 USDC
    expect(unitPrice(295_012000n, 6, ETH / 10n, 18)).toBe("2950.12"); // 0.1 ETH -> 295.012 USDC
  });

  it("works the other way round, with the decimals of each side", () => {
    expect(unitPrice(ETH / 2n, 18, 1475_060000n, 6)).toBe("0.000338969"); // 1475.06 USDC -> 0.5 ETH
  });

  it("rounds to 6 significant digits and drops a bare .0", () => {
    expect(unitPrice(2950_123456n, 6, ETH, 18)).toBe("2950.12");
    expect(unitPrice(2950_129999n, 6, ETH, 18)).toBe("2950.13");
    expect(unitPrice(3000_000000n, 6, ETH, 18)).toBe("3000");
    expect(unitPrice(1234567_890000n, 6, ETH, 18)).toBe("1234570");
  });

  it("is left out when either side is zero", () => {
    expect(unitPrice(0n, 6, ETH, 18)).toBeUndefined();
    expect(unitPrice(USDC, 6, 0n, 18)).toBeUndefined();
  });
});
