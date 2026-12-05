import { describe, expect, it } from "vitest";
import { ERC20_SELECTORS, ERC20_TRANSFER_TOPIC, encodeApprove, encodeTransfer, parseTokenAmount } from "../../../packages/core/tokens/erc20.js";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe("ERC-20 transfer encoding", () => {
  it("encodes transfer(address,uint256) as selector, padded address, padded amount", () => {
    expect(ERC20_SELECTORS.transfer).toBe("0xa9059cbb");
    expect(encodeTransfer(RAHUL, 10_000_000n)).toBe(
      "0xa9059cbb" +
        "00000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c8" +
        "0000000000000000000000000000000000000000000000000000000000989680",
    );
  });

  it("encodes approve(address,uint256) for an exact amount", () => {
    expect(ERC20_SELECTORS.approve).toBe("0x095ea7b3");
    expect(encodeApprove(RAHUL, 10_000_000n)).toBe(
      "0x095ea7b3" +
        "00000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c8" +
        "0000000000000000000000000000000000000000000000000000000000989680",
    );
  });

  it("exposes the Transfer event topic", () => {
    expect(ERC20_TRANSFER_TOPIC).toBe("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef");
  });
});

describe("parseTokenAmount", () => {
  it("converts a human amount with the token's decimals", () => {
    expect(parseTokenAmount("12.5", 6)).toBe(12_500_000n);
    expect(parseTokenAmount("1", 2)).toBe(100n);
    expect(parseTokenAmount("0.01", 8)).toBe(1_000_000n);
    expect(parseTokenAmount("1.5", 18)).toBe(1_500_000_000_000_000_000n);
    expect(parseTokenAmount("0", 6)).toBe(0n);
    expect(parseTokenAmount("7", 0)).toBe(7n);
  });

  it("returns null instead of rounding or guessing", () => {
    expect(parseTokenAmount("1.234", 2)).toBeNull(); // more decimal places than the token has
    expect(parseTokenAmount("1.5", 0)).toBeNull();
    for (const bad of ["1e3", ".5", "5.", "1,000", "-1", "+1", " 5 ", "", "0x10", "01", "١٢"]) {
      expect(parseTokenAmount(bad, 6), JSON.stringify(bad)).toBeNull();
    }
  });

  it("returns null for amounts above uint256", () => {
    expect(parseTokenAmount((2n ** 256n).toString(), 0)).toBeNull();
    expect(parseTokenAmount((2n ** 256n - 1n).toString(), 0)).toBe(2n ** 256n - 1n);
  });
});
