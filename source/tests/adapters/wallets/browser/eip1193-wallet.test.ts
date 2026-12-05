import { describe, expect, it, vi } from "vitest";
import { MockEip1193Provider } from "../../../helpers/mock-eip1193.js";
import { createMetaMaskWallet } from "../../../../packages/adapters/wallets/metamask/metamask.js";
import { Eip1193Wallet, WALLET_PRIORITY_FEE_WEI } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";

describe("Eip1193Wallet", () => {
  it("reads account, chain and balance through EIP-1193", async () => {
    const provider = new MockEip1193Provider({ balances: { "0x0000000000000000000000000000000000000a11": 5n } });
    const wallet = new Eip1193Wallet(provider);
    expect((await wallet.connect()).toLowerCase()).toBe("0x0000000000000000000000000000000000000a11");
    expect(await wallet.getChainId()).toBe(31337);
    expect(await wallet.getBalance("0x0000000000000000000000000000000000000a11")).toBe(5n);
  });

  it("reads the latest block's timestamp (the clock the chain checks deadlines against)", async () => {
    const provider = new MockEip1193Provider();
    provider.blockTimestamp = 1_900_000_000n;
    expect(await new Eip1193Wallet(provider).getLatestBlockTimestamp()).toBe(1_900_000_000n);
  });

  it("maps EIP-1193 user rejection (4001) to USER_REJECTED", async () => {
    const provider = new MockEip1193Provider();
    provider.walletBehaviour = "reject";
    const wallet = new Eip1193Wallet(provider);
    await expect(
      wallet.sendTransaction({ chainId: 31337, from: "0x0000000000000000000000000000000000000a11", to: "0x0000000000000000000000000000000000000002", value: 1n, data: "0x" }),
    ).rejects.toMatchObject({ code: "USER_REJECTED" });
  });

  it("returns null account when disconnected and reports account/chain events", async () => {
    const provider = new MockEip1193Provider({ account: null });
    const wallet = new Eip1193Wallet(provider);
    expect(await wallet.getAccount()).toBeNull();
    const seen: unknown[] = [];
    const off1 = wallet.onAccountsChanged((a) => seen.push(a));
    const off2 = wallet.onChainChanged((c) => seen.push(c));
    provider.switchAccount("0x0000000000000000000000000000000000000002");
    provider.switchChain(11155111);
    provider.switchAccount(null);
    off1();
    off2();
    provider.switchChain(1);
    expect(seen).toEqual(["0x0000000000000000000000000000000000000002", 11155111, null]);
  });

  it("rejects malformed provider responses", async () => {
    const wallet = new Eip1193Wallet({ request: async () => "not-hex" });
    await expect(wallet.getChainId()).rejects.toMatchObject({ code: "RPC_ERROR" });
    const badHash = new Eip1193Wallet({ request: async () => "0x1234" });
    await expect(
      badHash.sendTransaction({ chainId: 31337, from: "0x0000000000000000000000000000000000000001", to: "0x0000000000000000000000000000000000000002", value: 1n, data: "0x" }),
    ).rejects.toMatchObject({ code: "RPC_ERROR" });
  });

  it("eth_call sends only to/data at the latest block and validates the returned bytes", async () => {
    const seen: unknown[] = [];
    const wallet = new Eip1193Wallet({
      request: async (args) => {
        seen.push(args);
        return "0xABcd";
      },
    });
    await expect(wallet.call({ to: "0x0000000000000000000000000000000000000002", data: "0x313ce567" })).resolves.toBe("0xabcd");
    expect(seen).toEqual([{ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000002", data: "0x313ce567" }, "latest"] }]);
    for (const bad of ["0xabc", "abcd", 42, null]) {
      const w = new Eip1193Wallet({ request: async () => bad });
      await expect(w.call({ to: "0x0000000000000000000000000000000000000002", data: "0x" }), String(bad)).rejects.toMatchObject({ code: "RPC_ERROR" });
    }
  });

  it("finds MetaMask and refuses other or missing providers", () => {
    expect(() => createMetaMaskWallet({})).toThrow(/MetaMask was not found .* reload this page/);
    expect(() => createMetaMaskWallet({ ethereum: { request: async () => null } })).toThrow(/is not MetaMask/);
    expect(createMetaMaskWallet({ ethereum: { isMetaMask: true, request: async () => null } }).id).toBe("metamask");
  });
});

describe("Eip1193Wallet.getGasPrice: what the wallet will likely pay", () => {
  it("uses base fee plus MetaMask's tip when eth_gasPrice is far lower (Sepolia, 2026-11-17)", async () => {
    const provider = new MockEip1193Provider({ gasPrice: 119n });
    provider.baseFeePerGas = 16n;
    expect(await new Eip1193Wallet(provider).getGasPrice()).toBe(16n + WALLET_PRIORITY_FEE_WEI);
  });

  it("keeps eth_gasPrice when it is higher, and on a chain without a base fee", async () => {
    const high = new MockEip1193Provider({ gasPrice: 50_000_000_000n });
    high.baseFeePerGas = 1_000_000_000n;
    expect(await new Eip1193Wallet(high).getGasPrice()).toBe(50_000_000_000n);
    expect(await new Eip1193Wallet(new MockEip1193Provider({ gasPrice: 7n })).getGasPrice()).toBe(7n);
  });
});

describe("Eip1193Wallet.disconnect", () => {
  it("asks the wallet to revoke this site's account access", async () => {
    const calls: { method: string; params?: unknown }[] = [];
    const wallet = new Eip1193Wallet({ request: async (args: { method: string; params?: readonly unknown[] }) => (calls.push(args), null) } as never);
    await wallet.disconnect();
    expect(calls).toEqual([{ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }]);
  });

  it("reports a wallet without the method as unsupported", async () => {
    const wallet = new Eip1193Wallet({ request: async () => { throw Object.assign(new Error("no"), { code: 4200 }); } } as never);
    await expect(wallet.disconnect()).rejects.toMatchObject({ code: "UNSUPPORTED_METHOD" });
  });
});

describe("switchChain when MetaMask does not know the network (4902)", () => {
  const unknownChain = Object.assign(new Error('Unrecognized chain ID "0xaa36a7". Try adding the chain using wallet_addEthereumChain first.'), { code: 4902 });

  it("adds the network with the offered RPC URL", async () => {
    const calls: string[] = [];
    const wallet = new Eip1193Wallet({
      request: async ({ method }) => {
        calls.push(method);
        if (method === "wallet_switchEthereumChain") throw unknownChain;
        return null;
      },
    });
    await wallet.switchChain(11155111, { chainName: "Sepolia", rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com", currencySymbol: "ETH" });
    expect(calls).toEqual(["wallet_switchEthereumChain", "wallet_addEthereumChain"]);
  });

  it("without an RPC URL says MetaMask lacks the network, not that it is on the wrong one", async () => {
    const wallet = new Eip1193Wallet({
      request: async () => {
        throw unknownChain;
      },
    });
    const err = await wallet.switchChain(11155111, { chainName: "Sepolia", rpcUrl: "", currencySymbol: "ETH" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "WRONG_NETWORK" });
    expect((err as Error).message).toContain("Your wallet does not have the Sepolia network");
    expect((err as Error).message).not.toContain("0xaa36a7");
  });
});

describe("switchChain when MetaMask refuses for another reason", () => {
  it("names the MetaMask error code and the manual switch, never the wallet's raw text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const wallet = new Eip1193Wallet({
      request: async () => {
        throw Object.assign(new Error("Internal JSON-RPC error: chainId mismatch 0x7a69"), { code: -32603 });
      },
    });
    const err = await wallet.switchChain(11155111, { chainName: "Sepolia", rpcUrl: "https://rpc.example", currencySymbol: "ETH" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "WRONG_NETWORK" });
    expect((err as Error).message).toContain("Your wallet did not switch to Sepolia (wallet error -32603)");
    expect((err as Error).message).not.toContain("0x7a69");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps the user's own decline as a decline", async () => {
    const wallet = new Eip1193Wallet({
      request: async () => {
        throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      },
    });
    await expect(wallet.switchChain(11155111, { chainName: "Sepolia", rpcUrl: "", currencySymbol: "ETH" })).rejects.toMatchObject({ code: "USER_REJECTED" });
  });
});
