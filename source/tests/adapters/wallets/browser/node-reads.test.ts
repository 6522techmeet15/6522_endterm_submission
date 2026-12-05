/** node-reads.ts: on the local chain, plain reads come from the node, not the wallet's cached "latest". */
import { describe, expect, it } from "vitest";
import { Eip1193Wallet, type Eip1193Provider } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { readsFromNode } from "../../../../packages/adapters/wallets/browser/node-reads.js";

const ACCOUNT = "0x5251C83AC8E471f32C9dc5fC75C91945022920E5";

/** A provider that answers from a table and records the methods it was asked. */
function fake(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const provider: Eip1193Provider = {
    request: async ({ method }) => {
      asked.push(method);
      if (!(method in answers)) throw new Error(`not expected: ${method}`);
      return answers[method];
    },
  };
  return { provider, asked };
}

describe("readsFromNode", () => {
  it("reads the balance and latest block time from the node, not from a wallet stuck on an old block (live run, block 19 vs 20)", async () => {
    // The wallet's cached answers: block 19, before the account was funded.
    const wallet = fake({ eth_getBalance: "0x0", eth_getBlockByNumber: { timestamp: "0x10" }, eth_accounts: [ACCOUNT], eth_chainId: "0x7a69", eth_sendTransaction: `0x${"ab".repeat(32)}` });
    const node = fake({ eth_getBalance: "0x56bc75e2d63100000", eth_getBlockByNumber: { timestamp: "0x6950a000" } });
    const w = new Eip1193Wallet(readsFromNode(wallet.provider, node.provider), { id: "user-wallet" });
    await expect(w.getBalance(ACCOUNT)).resolves.toBe(100n * 10n ** 18n);
    await expect(w.getLatestBlockTimestamp()).resolves.toBe(0x6950a000n);
    expect(wallet.asked).toEqual([]);
  });

  it("keeps accounts, chain, signing and sending with the wallet: the node never sees them", async () => {
    const wallet = fake({ eth_accounts: [ACCOUNT], eth_chainId: "0x7a69", eth_sendTransaction: "0x1", eth_signTypedData_v4: "0x2", wallet_sendCalls: { id: "x" } });
    const node = fake({});
    const p = readsFromNode(wallet.provider, node.provider);
    for (const method of ["eth_accounts", "eth_chainId", "eth_sendTransaction", "eth_signTypedData_v4", "wallet_sendCalls"]) await p.request({ method, params: [] });
    expect(node.asked).toEqual([]);
    expect(wallet.asked).toEqual(["eth_accounts", "eth_chainId", "eth_sendTransaction", "eth_signTypedData_v4", "wallet_sendCalls"]);
  });

  it("passes the wallet's account and chain events through", () => {
    const added: string[] = [];
    const removed: string[] = [];
    const wallet: Eip1193Provider = { request: async () => null, on: (e) => added.push(e), removeListener: (e) => removed.push(e) };
    const p = readsFromNode(wallet, fake({}).provider);
    const listener = () => undefined;
    p.on?.("accountsChanged", listener);
    p.removeListener?.("accountsChanged", listener);
    expect(added).toEqual(["accountsChanged"]);
    expect(removed).toEqual(["accountsChanged"]);
  });

  it("fails a read when the node fails, instead of falling back to the wallet's old answer", async () => {
    const wallet = fake({ eth_getBalance: "0x0" });
    const down: Eip1193Provider = { request: async () => { throw new Error("relay down"); } };
    await expect(new Eip1193Wallet(readsFromNode(wallet.provider, down), { id: "user-wallet" }).getBalance(ACCOUNT)).rejects.toThrow();
    expect(wallet.asked).toEqual([]);
  });
});
