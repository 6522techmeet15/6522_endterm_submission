import { AbiCoder, Interface } from "ethers";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { SEPOLIA_PRICE_FEED, type PriceFeedConfig } from "../../../packages/shared/config/price-feeds.js";
import {
  formatRate,
  formatUsdCents,
  NO_FEED_MESSAGE,
  parseUsdCents,
  rateMoveBps,
  readEthUsd,
  usdCentsToWei,
  weiToUsdCents,
  type ContractCaller,
} from "../../../packages/core/pricing/eth-usd.js";

const abi = AbiCoder.defaultAbiCoder();
const agg = new Interface([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
]);
const FEED: PriceFeedConfig = SEPOLIA_PRICE_FEED;
const NOW = 1_795_275_877;

interface Fake {
  decimals?: number;
  description?: string;
  roundId?: bigint;
  answer?: bigint;
  updatedAt?: number;
  answeredInRound?: bigint;
  fail?: boolean;
  noCode?: boolean;
}

function caller(f: Fake = {}): ContractCaller & { calls: { to: Address; data: Hex }[] } {
  const calls: { to: Address; data: Hex }[] = [];
  return {
    calls,
    async call(req) {
      calls.push(req);
      if (f.fail) throw new Error("connection refused at https://secret-rpc.example/key123");
      if (f.noCode) return "0x" as Hex;
      const sel = req.data.slice(0, 10);
      if (sel === agg.getFunction("decimals")!.selector) return abi.encode(["uint8"], [f.decimals ?? 8]) as Hex;
      if (sel === agg.getFunction("description")!.selector) return abi.encode(["string"], [f.description ?? "ETH / USD"]) as Hex;
      const round = f.roundId ?? 18446744073709589426n;
      return abi.encode(
        ["uint80", "int256", "uint256", "uint256", "uint80"],
        [round, f.answer ?? 168016000000n, f.updatedAt ?? NOW - 409, f.updatedAt ?? NOW - 409, f.answeredInRound ?? round],
      ) as Hex;
    },
  };
}

async function code(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AccessLayerError);
    return { code: (e as AccessLayerError).code, message: (e as AccessLayerError).message };
  }
  throw new Error("expected a failure");
}

describe("readEthUsd", () => {
  it("reads the configured feed and returns a checked quote", async () => {
    const c = caller();
    const q = await readEthUsd(c, FEED, NOW, 3600);
    expect(q).toMatchObject({ answer: 168016000000n, decimals: 8, updatedAt: NOW - 409, label: "Chainlink price feed" });
    expect(c.calls.every((x) => x.to === FEED.ethUsd)).toBe(true);
  });

  it("refuses a network without a feed and says to use ETH", async () => {
    const e = await code(readEthUsd(caller(), undefined, NOW, 3600));
    expect(e).toEqual({ code: "PRICE_UNAVAILABLE", message: NO_FEED_MESSAGE });
  });

  it("never passes on the provider's error text", async () => {
    const e = await code(readEthUsd(caller({ fail: true }), FEED, NOW, 3600));
    expect(e.code).toBe("PRICE_UNAVAILABLE");
    expect(e.message).not.toMatch(/secret|key123|refused/);
    expect(e.message).toMatch(/ask again|in ETH/);
  });

  it("refuses an address without a contract", async () => {
    expect((await code(readEthUsd(caller({ noCode: true }), FEED, NOW, 3600))).code).toBe("PRICE_UNAVAILABLE");
  });

  it.each([
    ["other decimals", { decimals: 18 }],
    ["other description", { description: "BTC / USD" }],
    ["zero answer", { answer: 0n }],
    ["negative answer", { answer: -1n }],
    ["incomplete round", { answeredInRound: 1n, roundId: 2n }],
    ["update in the future", { updatedAt: NOW + 3600 }],
  ] as const)("refuses %s", async (_name, fake) => {
    const e = await code(readEthUsd(caller(fake), FEED, NOW, 3600));
    expect(e.code).toBe("PRICE_UNAVAILABLE");
    expect(e.message).toMatch(/in ETH/);
  });

  it("refuses a stale price and gives its age and the limit", async () => {
    const e = await code(readEthUsd(caller({ updatedAt: NOW - 2 * 3600 }), FEED, NOW, 3600));
    expect(e.code).toBe("PRICE_STALE");
    expect(e.message).toContain("2 hours old");
    expect(e.message).toContain("60 minutes");
    expect(e.message).toMatch(/nothing was prepared/);
  });

  it("accepts a price exactly at the age limit", async () => {
    await expect(readEthUsd(caller({ updatedAt: NOW - 3600 }), FEED, NOW, 3600)).resolves.toBeDefined();
  });
});

describe("conversion", () => {
  const q = { answer: 3000_00000000n, decimals: 8 };

  it("converts dollars to wei, rounding up", () => {
    // $10 at $3,000: 0.00333… ETH, rounded up to the next wei.
    expect(usdCentsToWei(1000n, q)).toBe(3333333333333334n);
    // An exact division is not rounded.
    expect(usdCentsToWei(300000n, q)).toBe(10n ** 18n);
    expect(usdCentsToWei(1n, { answer: 168016000000n, decimals: 8 })).toBe(5951814112942n);
  });

  it("the recipient gets at least the dollar amount at the quoted price", () => {
    for (const cents of [1n, 99n, 1000n, 123456n]) {
      expect(weiToUsdCents(usdCentsToWei(cents, q), q)).toBeGreaterThanOrEqual(cents);
    }
  });

  it("measures price moves in basis points, rounded up", () => {
    expect(rateMoveBps(10_000n, 10_100n)).toBe(100);
    expect(rateMoveBps(10_000n, 9_899n)).toBe(101);
    expect(rateMoveBps(3000n, 3000n)).toBe(0);
  });
});

describe("parseUsdCents", () => {
  it.each([
    ["10", 1000n],
    ["10.5", 1050n],
    ["10.50", 1050n],
    ["0.01", 1n],
    ["1250", 125000n],
  ] as const)("reads %s", (text, cents) => expect(parseUsdCents(text)).toBe(cents));

  it.each(["0", "0.00", "10.005", "1,000", "1e3", "-5", " 10", "10 ", "$10", ".5", "01", "", "10."])("refuses %j", (text) =>
    expect(parseUsdCents(text)).toBeNull(),
  );
});

describe("formatting", () => {
  it("formats cents and rates", () => {
    expect(formatUsdCents(123456n)).toBe("1,234.56");
    expect(formatUsdCents(5n)).toBe("0.05");
    expect(formatRate({ answer: 168016000000n, decimals: 8 })).toBe("1,680.16");
  });
});
