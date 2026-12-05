import { describe, expect, it, vi } from "vitest";
import { AccessLayerError } from "../../../../packages/shared/errors/errors.js";
import { Eip1193Wallet, type Eip1193Provider } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { SwitchableProvider } from "../../../../packages/adapters/wallets/browser/switchable-provider.js";

type Listener = (...args: unknown[]) => void;

function fakeProvider(account: string | null, chainId = "0xaa36a7") {
  const listeners = new Map<string, Set<Listener>>();
  const provider: Eip1193Provider & { emit(event: string, value: unknown): void; count(event: string): number } = {
    request: vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return account ? [account] : [];
      if (method === "eth_chainId") return chainId;
      if (method === "eth_sendTransaction") return `0x${"ab".repeat(32)}`;
      throw Object.assign(new Error("unsupported"), { code: 4200 });
    }),
    on: (event, listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
    emit: (event, value) => {
      for (const l of listeners.get(event) ?? []) l(value);
    },
    count: (event) => listeners.get(event)?.size ?? 0,
  };
  return provider;
}

const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("SwitchableProvider", () => {
  it("with no wallet chosen, has no account and refuses every other request with a message", async () => {
    const provider = new SwitchableProvider();
    expect(await provider.request({ method: "eth_accounts" })).toEqual([]);
    const error = await provider.request({ method: "eth_sendTransaction", params: [{}] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccessLayerError);
    expect((error as AccessLayerError).code).toBe("WALLET_NOT_CONNECTED");
    expect((error as AccessLayerError).message).toMatch(/Click Connect wallet/);
  });

  it("forwards requests to the chosen wallet only", async () => {
    const browser = fakeProvider(ALICE);
    const phone = fakeProvider(BOB);
    const provider = new SwitchableProvider();
    await provider.use(browser);
    expect(await provider.request({ method: "eth_accounts" })).toEqual([ALICE]);
    const browserCalls = vi.mocked(browser.request).mock.calls.length;
    await provider.use(phone);
    expect(await provider.request({ method: "eth_accounts" })).toEqual([BOB]);
    await provider.request({ method: "eth_sendTransaction", params: [{}] });
    expect(vi.mocked(browser.request).mock.calls.length).toBe(browserCalls); // nothing reaches the old wallet
    expect(vi.mocked(phone.request).mock.calls.map((c) => c[0].method)).toContain("eth_sendTransaction");
  });

  it("moves listeners to the new wallet and announces its account and chain", async () => {
    const browser = fakeProvider(ALICE);
    const phone = fakeProvider(BOB, "0x1");
    const provider = new SwitchableProvider();
    await provider.use(browser);
    const accounts: unknown[] = [];
    const chains: unknown[] = [];
    provider.on("accountsChanged", (a) => accounts.push(a));
    provider.on("chainChanged", (c) => chains.push(c));
    expect(browser.count("accountsChanged")).toBe(1);

    await provider.use(phone);
    expect(browser.count("accountsChanged")).toBe(0);
    expect(phone.count("accountsChanged")).toBe(1);
    expect(accounts).toEqual([[BOB]]);
    expect(chains).toEqual(["0x1"]);

    // Events from the old wallet no longer reach the app; the new one's do.
    browser.emit("accountsChanged", [ALICE]);
    phone.emit("accountsChanged", []);
    expect(accounts).toEqual([[BOB], []]);
  });

  it("switching to no wallet tells listeners there is no account", async () => {
    const provider = new SwitchableProvider();
    await provider.use(fakeProvider(ALICE));
    const accounts: unknown[] = [];
    provider.on("accountsChanged", (a) => accounts.push(a));
    await provider.use(null);
    expect(accounts).toEqual([[]]);
    expect(provider.current).toBeNull();
  });

  it("a switch invalidates what the wallet adapter reports, like an account change in MetaMask", async () => {
    const provider = new SwitchableProvider();
    const wallet = new Eip1193Wallet(provider);
    const seen: (string | null)[] = [];
    wallet.onAccountsChanged((a) => seen.push(a));
    await provider.use(fakeProvider(ALICE));
    await provider.use(fakeProvider(BOB));
    await provider.use(null);
    expect(seen).toEqual([ALICE, BOB, null]);
    expect(await wallet.getAccount()).toBeNull();
  });

  it("a removed listener is not called again", async () => {
    const provider = new SwitchableProvider();
    const listener = vi.fn();
    provider.on("accountsChanged", listener);
    provider.removeListener("accountsChanged", listener);
    await provider.use(fakeProvider(ALICE));
    expect(listener).not.toHaveBeenCalled();
  });
});
