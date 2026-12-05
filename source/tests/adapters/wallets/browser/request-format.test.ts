import { describe, expect, it } from "vitest";
import { caip2, normalizeCallsRequest, normalizeTransactionRequest, normalizeTypedData } from "../../../../packages/adapters/wallets/browser/request-format.js";
import { Eip1193Wallet, UNSUPPORTED_REMEDY } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { detectWalletSupport } from "../../../../packages/adapters/wallets/browser/wallet-support.js";
import { MockEip1193Provider } from "../../../helpers/mock-eip1193.js";

const FROM = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TO = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("the standard request format", () => {
  it("writes a transaction the one way every wallet reads: lower-case hex, no leading zeros, no fee fields", () => {
    expect(normalizeTransactionRequest({ from: FROM, to: TO, value: "0x00de0b6b3a7640000", data: "0xABCD", chainId: "0xaa36a7", gas: "0x5208" })).toEqual({
      from: FROM.toLowerCase(),
      to: TO.toLowerCase(),
      value: "0xde0b6b3a7640000",
      data: "0xabcd",
      chainId: "0xaa36a7",
      gas: "0x5208",
    });
    expect(normalizeTransactionRequest({ from: FROM, to: TO, value: 0n, chainId: "0x1" })).toMatchObject({ value: "0x0", data: "0x" });
  });

  it("refuses what not every wallet parses, saying nothing was sent", () => {
    const ok = { from: FROM, to: TO, value: "0x1", data: "0x", chainId: "0x1" };
    for (const bad of [
      { ...ok, gasPrice: "0x1" },
      { ...ok, maxFeePerGas: "0x1" },
      { ...ok, nonce: "0x1" },
      { ...ok, to: "0x1234" },
      { ...ok, data: "0xabc" },
      { ...ok, value: "12" },
      { ...ok, chainId: "0x0" },
      { ...ok, gas: "0x0" },
      null,
    ]) {
      expect(() => normalizeTransactionRequest(bad), JSON.stringify(bad)).toThrow(/does not follow the standard format .* nothing was sent to your wallet/);
    }
  });

  it("checks an EIP-5792 batch: version 2.0.0, all or nothing, 1 to 10 calls, empty data left out", () => {
    const batch = { version: "2.0.0", from: FROM, chainId: "0xaa36a7", atomicRequired: true, calls: [{ to: TO, value: "0x1", data: "0x" }, { to: TO, value: "0x0", data: "0xAB" }] };
    expect(normalizeCallsRequest(batch)).toEqual({
      version: "2.0.0",
      from: FROM.toLowerCase(),
      chainId: "0xaa36a7",
      atomicRequired: true,
      calls: [
        { to: TO.toLowerCase(), value: "0x1" },
        { to: TO.toLowerCase(), value: "0x0", data: "0xab" },
      ],
    });
    expect(() => normalizeCallsRequest({ ...batch, version: "1.0" })).toThrow(/2\.0\.0/);
    expect(() => normalizeCallsRequest({ ...batch, atomicRequired: false })).toThrow(/all or nothing/);
    expect(() => normalizeCallsRequest({ ...batch, calls: Array(11).fill(batch.calls[0]) })).toThrow(/1 to 10 calls/);
  });

  it("signs only EIP-712 typed data for the wallet's own chain", () => {
    const td = { types: { EIP712Domain: [{ name: "chainId", type: "uint256" }], Order: [{ name: "a", type: "uint256" }] }, primaryType: "Order", domain: { chainId: 11155111 }, message: { a: 1n } };
    expect(JSON.parse(normalizeTypedData(td, 11155111))).toMatchObject({ primaryType: "Order", message: { a: "1" } });
    expect(() => normalizeTypedData(td, 1)).toThrow(/for another chain/);
    expect(() => normalizeTypedData({ ...td, primaryType: "Nope" }, 11155111)).toThrow(/primaryType/);
  });

  it("names chains in CAIP-2 form", () => {
    expect(caip2(11155111)).toBe("eip155:11155111");
  });
});

describe("a wallet that does not offer a method", () => {
  it("says what could not be done, that nothing happened, and what to do instead", async () => {
    const provider = new MockEip1193Provider({ account: FROM.toLowerCase(), chainId: 11155111 });
    const original = provider.request.bind(provider);
    provider.request = async (args) => (args.method === "eth_signTypedData_v4" ? Promise.reject(Object.assign(new Error("nope"), { code: 4200 })) : original(args));
    const wallet = new Eip1193Wallet(provider);
    const typedData = { types: { EIP712Domain: [], Order: [] }, primaryType: "Order", domain: { chainId: 11155111 }, message: {} };
    await expect(wallet.signTypedData({ from: FROM as `0x${string}`, typedData })).rejects.toMatchObject({ code: "UNSUPPORTED_METHOD", message: UNSUPPORTED_REMEDY.eth_signTypedData_v4 });
    expect(UNSUPPORTED_REMEDY.eth_signTypedData_v4).toMatch(/nothing was signed\. Use a swap instead, or choose a wallet/);
  });
});

describe("detectWalletSupport", () => {
  const base = { account: FROM, appChainId: 11155111, appChainName: "Sepolia", metaMask: false, known: true, approvedMethods: null, timeoutMs: 50 };
  const provider = (answers: Record<string, unknown>) => ({
    request: async ({ method }: { method: string }) => {
      const a = answers[method];
      if (a instanceof Error) throw a;
      return a;
    },
  });
  const support = (s: Awaited<ReturnType<typeof detectWalletSupport>>, f: string) => s.items.find((i) => i.feature === f)?.support;

  it("reads batches from EIP-5792 and keeps MetaMask's permissions to MetaMask", async () => {
    const s = await detectWalletSupport(provider({ eth_chainId: "0xaa36a7", wallet_getCapabilities: { "0xaa36a7": { atomic: { status: "supported" } } } }), base);
    expect(s).toMatchObject({ chain: "eip155:11155111", onAppChain: true });
    expect(support(s, "batches")).toBe("yes");
    expect(support(s, "permissions")).toBe("no");
    expect(support(s, "limit_orders")).toBe("yes");
    expect(support(await detectWalletSupport(provider({ eth_chainId: "0xaa36a7" }), { ...base, metaMask: true }), "permissions")).toBe("yes");
  });

  it("a wallet without EIP-5792 sends one at a time; one that does not answer is not known", async () => {
    const missing = await detectWalletSupport(provider({ eth_chainId: "0x1", wallet_getCapabilities: Object.assign(new Error("x"), { code: -32601 }) }), base);
    expect(support(missing, "batches")).toBe("no");
    expect(missing.onAppChain).toBe(false);
    expect(missing.items[0]?.note).toContain("Switch your wallet to Sepolia first");
    const silent = await detectWalletSupport({ request: () => new Promise(() => {}) }, base);
    expect(support(silent, "batches")).toBe("unknown");
    expect(silent.chain).toBeNull();
  });

  it("a phone wallet: exactly the methods its session approved", async () => {
    const s = await detectWalletSupport(provider({ eth_chainId: "0xaa36a7" }), { ...base, known: false, approvedMethods: ["eth_sendTransaction"] });
    expect(support(s, "payments")).toBe("yes");
    expect(support(s, "limit_orders")).toBe("no");
    expect(support(s, "batches")).toBe("no");
    expect(support(s, "add_token")).toBe("no");
  });

  it("an unknown browser wallet: order signing is tried, not promised", async () => {
    const s = await detectWalletSupport(provider({ eth_chainId: "0xaa36a7", wallet_getCapabilities: {} }), { ...base, known: false });
    expect(support(s, "limit_orders")).toBe("unknown");
  });
});
