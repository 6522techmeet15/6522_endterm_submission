import { describe, expect, it } from "vitest";
import { TOKEN_LISTS } from "../../../packages/shared/config/tokens.js";
import type { TokenListEntry } from "../../../packages/shared/config/token-list.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";

const A = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";
const B = "0x00000000000000000000000000000000000000D1";
const entry = (over: Partial<TokenListEntry> = {}): TokenListEntry => ({ symbol: "TUSD", address: A, decimals: 6, maxTransfer: "1000", ...over });

describe("TokenRegistry: caps and unique labels", () => {
  it("converts the cap to raw units with the token's decimals", () => {
    const registry = new TokenRegistry([entry(), entry({ symbol: "EURS", address: B, decimals: 2, maxTransfer: "1" })]);
    expect(registry.resolve("TUSD")).toMatchObject({ status: "listed", token: { maxTransferRaw: 1_000_000_000n } });
    expect(registry.resolve("EURS")).toMatchObject({ status: "listed", token: { maxTransferRaw: 100n } });
  });

  it("refuses a listed token without a usable cap", () => {
    const withoutCap = { symbol: "TUSD", address: A, decimals: 6 } as unknown as TokenListEntry;
    expect(() => new TokenRegistry([withoutCap])).toThrow(/maxTransfer/);
    for (const maxTransfer of ["0", "0.0", "abc", "-5", "1e3", "1,000", " 5", "1.2345678"]) {
      expect(() => new TokenRegistry([entry({ maxTransfer })]), maxTransfer).toThrow(/maxTransfer/);
    }
  });

  it("refuses two entries with the same label, whatever the case", () => {
    expect(() => new TokenRegistry([entry({ symbol: "USD" }), entry({ symbol: "usd", address: B })])).toThrow(/listed twice/);
  });

  it("resolves a label with other case and surrounding spaces", () => {
    const registry = new TokenRegistry([entry({ symbol: "USDC" }), entry({ symbol: "USDC.aave", address: B })]);
    expect(registry.resolve(" usdc.AAVE ")).toMatchObject({ status: "listed", token: { symbol: "USDC.aave", address: B } });
    expect(registry.resolve("usdc")).toMatchObject({ status: "listed", token: { symbol: "USDC", address: A } });
  });
});

describe("configured token lists", () => {
  it("every network's list builds without error", () => {
    for (const [key, list] of Object.entries(TOKEN_LISTS)) {
      expect(() => new TokenRegistry(list), key).not.toThrow();
    }
  });

  it("Sepolia lists the 14 verified tokens with unique labels and addresses", () => {
    const registry = new TokenRegistry(TOKEN_LISTS.sepolia);
    const tokens = registry.list();
    expect(tokens.map((t) => t.symbol)).toEqual([
      "USDC", "EURC", "PYUSD", "LINK", "WETH", "DAI", "USDC.aave", "USDT", "WBTC", "WETH.aave", "LINK.aave", "AAVE", "EURS", "GHO",
    ]);
    expect(new Set(tokens.map((t) => t.address)).size).toBe(14);
    expect(registry.resolve("USDC")).toMatchObject({ token: { address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", decimals: 6, maxTransferRaw: 1_000_000_000n } });
    expect(registry.resolve("USDC.aave")).toMatchObject({ token: { address: "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8" } });
    expect(registry.resolve("WBTC")).toMatchObject({ token: { decimals: 8, maxTransferRaw: 100_000_000n } });
    expect(registry.resolve("EURS")).toMatchObject({ token: { decimals: 2, maxTransferRaw: 100_000n } });
  });

  it("Anvil keeps TUSD with a cap of 1000", () => {
    expect(new TokenRegistry(TOKEN_LISTS.anvil).resolve("TUSD")).toMatchObject({ token: { maxTransferRaw: 1_000_000_000n } });
  });
});

describe("TokenRegistry.suggest", () => {
  const listed = (symbols: string[]) =>
    new TokenRegistry(symbols.map((symbol, i) => ({ symbol, address: `0x${(i + 1).toString(16).padStart(40, "0")}`, decimals: 6, maxTransfer: "1000" })));

  it("offers listed symbols one or two letters off, or sharing their start; never resolves by itself", () => {
    const r = listed(["USDC", "USDC.aave", "DAI", "WETH", "LINK"]);
    expect(r.suggest("usdcc")).toEqual(["USDC"]);
    expect(r.suggest("usdc.")).toEqual(["USDC", "USDC.aave"]);
    expect(r.suggest("dia")).toEqual(["DAI"]);
    expect(r.suggest("weht")).toEqual(["WETH"]);
    expect(r.suggest("pepe")).toEqual([]);
    expect(r.resolve("usdcc").status).toBe("unknown_symbol");
  });
});

