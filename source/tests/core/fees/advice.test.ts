import { describe, expect, it } from "vitest";
import { cardAdvice, feeAdvice, feeRatio, weiToEth } from "../../../packages/core/fees/advice.js";

const gwei = (n: number) => BigInt(Math.round(n * 1e9));
/** `count` past blocks at `past` gwei, then the next block at `next` gwei. */
const history = (past: number, next: number, count = 30) => [...Array<bigint>(count).fill(gwei(past)), gwei(next)];

describe("network fee advice (code reads the chain, the user decides)", () => {
  it("labels now against the median of the recent blocks", () => {
    expect(feeAdvice(history(10, 5)).level).toBe("quiet");
    expect(feeAdvice(history(10, 10)).level).toBe("normal");
    expect(feeAdvice(history(10, 15)).level).toBe("normal");
    expect(feeAdvice(history(10, 20)).level).toBe("busy");
    expect(feeAdvice(history(10, 40)).level).toBe("very_busy");
  });

  it("does not judge from too little history or a zero base fee", () => {
    expect(feeAdvice(history(10, 40, 5)).level).toBe("unknown");
    expect(feeAdvice(history(0, 40)).level).toBe("unknown");
    expect(feeAdvice([]).level).toBe("unknown");
  });

  it("works out a plain transfer's fee now and at the usual level, with the tip", () => {
    const a = feeAdvice(history(10, 40));
    expect(a.transferFeeNowWei).toBe((gwei(40) + gwei(1.5)) * 21_000n);
    expect(a.transferFeeTypicalWei).toBe((gwei(10) + gwei(1.5)) * 21_000n);
    expect(feeRatio(a)).toBe("4.0");
    expect(weiToEth(a.transferFeeNowWei)).toBe("0.000871");
  });

  it("says nothing on a card unless fees are high, and never advises waiting past a due date", () => {
    expect(cardAdvice(feeAdvice(history(10, 10)))).toBeNull();
    expect(cardAdvice(feeAdvice(history(10, 5)))).toBeNull();
    expect(cardAdvice(feeAdvice(history(10, 40)))).toMatch(/very high.*4\.0×.*you decide when to pay/);
    expect(cardAdvice(feeAdvice(history(10, 40)), { dueInDays: 1 })).toMatch(/due soon, so waiting is not advised/);
  });

  it("uses the network's own median tip when it reports one, MetaMask's default otherwise", () => {
    const withTips = feeAdvice(history(10, 40), [gwei(2), 0n, gwei(4), gwei(3)]); // empty blocks report 0
    expect(withTips.tipWei).toBe(gwei(3));
    expect(withTips.tipSource).toBe("network");
    expect(withTips.transferFeeNowWei).toBe((gwei(40) + gwei(3)) * 21_000n);
    expect(feeAdvice(history(10, 40), [0n, 0n]).tipSource).toBe("default");
  });

  it("prices the card's own payment with its gas estimate, so a token payment is not understated", () => {
    const a = feeAdvice(history(10, 40));
    expect(cardAdvice(a, { gasUnits: 65_000n })).toMatch(/This payment costs about 0\.002697 ETH in fees now/);
    expect(cardAdvice(a)).toMatch(/A plain ETH payment costs about 0\.000871 ETH/);
  });
});
