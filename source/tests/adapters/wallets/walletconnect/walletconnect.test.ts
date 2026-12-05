import { describe, expect, it, vi } from "vitest";
import { AccessLayerError } from "../../../../packages/shared/errors/errors.js";
import { Eip1193Wallet } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import {
  AUTOMATIC_PAYMENTS_NEED_METAMASK_MESSAGE,
  CAPABILITIES_TIMEOUT_MS,
  isWalletConnectProjectId,
  PHONE_UNSUPPORTED_MESSAGE,
  PAIRING_FAILED_MESSAGE,
  READ_FAILED_MESSAGE,
  WALLETCONNECT_METHODS,
  WalletConnectConnection,
  type UniversalProviderLike,
  type WalletConnectOptions,
  walletConnectRpcUrl,
} from "../../../../packages/adapters/wallets/walletconnect/walletconnect.js";

/** Records plain reads and answers them like an RPC server would. */
function fakeRpc(answer: (method: string) => unknown = () => ({ result: "0xde0b6b3a7640000" })) {
  const calls: { url: string; method: string; params: unknown }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown };
    calls.push({ url: String(url), method: body.method, params: body.params });
    const reply = answer(body.method);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...(reply as object) }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

type Listener = (...args: unknown[]) => void;

const PROJECT_ID = "0123456789abcdef0123456789abcdef";
const ACCOUNT = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const URI = "wc:abc123@2?relay-protocol=irn&symKey=00ff";

/** Stands in for @walletconnect/universal-provider: the phone's answer is chosen per test. */
class FakeUniversalProvider implements UniversalProviderLike {
  session: UniversalProviderLike["session"] = undefined;
  readonly listeners = new Map<string, Set<Listener>>();
  readonly requests: { method: string; params?: unknown; chain: string | undefined }[] = [];
  connectOpts: unknown;
  aborted = false;
  disconnected = false;
  constructor(private readonly phone: "approve" | "decline" | "expire") {}

  async connect(opts: { readonly optionalNamespaces: Record<string, unknown> }): Promise<unknown> {
    this.connectOpts = opts;
    this.emit("display_uri", URI);
    if (this.phone === "decline") throw Object.assign(new Error("User rejected."), { code: 5000 });
    if (this.phone === "expire") throw new Error("Proposal expired");
    this.session = { peer: { metadata: { name: "MetaMask Wallet" } } };
    return this.session;
  }
  async request(args: { method: string; params?: unknown }, chain?: string): Promise<unknown> {
    this.requests.push({ ...args, chain });
    if (args.method === "eth_chainId") return 11155111; // the library answers with a number
    if (args.method === "eth_accounts") return [ACCOUNT];
    return "0x";
  }
  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.session = undefined;
  }
  abortPairingAttempt(): void {
    this.aborted = true;
  }
  on(event: string, listener: Listener): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  removeListener(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) l(...args);
  }
}

function options(fake: FakeUniversalProvider, overrides: Partial<WalletConnectOptions> = {}): WalletConnectOptions {
  return {
    projectId: PROJECT_ID,
    chainId: 11155111,
    metadata: { name: "ETHPS", description: "test", url: "http://localhost:5173", icons: [] },
    load: async () => fake,
    ...overrides,
  };
}

async function paired(): Promise<{ fake: FakeUniversalProvider; connection: WalletConnectConnection }> {
  const fake = new FakeUniversalProvider("approve");
  const connection = await WalletConnectConnection.open(options(fake));
  await connection.pair(() => undefined);
  return { fake, connection };
}

describe("WalletConnectConnection", () => {
  it("refuses to start without a valid project ID, and says how to set one", async () => {
    expect(isWalletConnectProjectId(PROJECT_ID)).toBe(true);
    expect(isWalletConnectProjectId("")).toBe(false);
    expect(isWalletConnectProjectId("not-a-project-id")).toBe(false);
    const error = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve"), { projectId: "x" })).catch((e: unknown) => e);
    expect((error as AccessLayerError).code).toBe("NO_PROVIDER");
    expect((error as AccessLayerError).message).toMatch(/VITE_WALLETCONNECT_PROJECT_ID/);
  });

  it("says WalletConnect could not be reached when the library cannot start", async () => {
    const error = await WalletConnectConnection.open({ ...options(new FakeUniversalProvider("approve")), load: async () => Promise.reject(new Error("socket")) }).catch((e: unknown) => e);
    expect((error as AccessLayerError).code).toBe("DISCONNECTED");
    expect((error as AccessLayerError).message).not.toMatch(/socket/);
  });

  it("asks only for the configured chain and the methods this app sends to a wallet", async () => {
    const { fake } = await paired();
    const ns = (fake.connectOpts as { optionalNamespaces: { eip155: { chains: string[]; methods: string[] } } }).optionalNamespaces.eip155;
    expect(ns.chains).toEqual(["eip155:11155111"]);
    expect(ns.methods).toEqual([...WALLETCONNECT_METHODS]);
    expect(ns.methods.filter((m) => /sign/i.test(m))).toEqual(["eth_signTypedData_v4"]); // the one signing method: limit orders
  });

  it("passes the network's RPC URL for reads when it has one", async () => {
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake, { chainId: 31337, rpcUrl: "http://127.0.0.1:8545" }));
    await connection.pair(() => undefined);
    const ns = (fake.connectOpts as { optionalNamespaces: { eip155: { rpcMap?: Record<string, string> } } }).optionalNamespaces.eip155;
    expect(ns.rpcMap).toEqual({ 31337: "http://127.0.0.1:8545" });
  });

  it("hands the pairing link to the page to draw as a QR code", async () => {
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake));
    const uris: string[] = [];
    await connection.pair((uri) => uris.push(uri));
    expect(uris).toEqual([URI]);
    expect(connection.hasSession).toBe(true);
    expect(connection.peerName).toBe("MetaMask Wallet");
    expect(fake.listeners.get("display_uri")?.size ?? 0).toBe(0); // the QR listener is removed afterwards
  });

  it("a declined connection is reported as the user's choice, with nothing connected", async () => {
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("decline")));
    const error = await connection.pair(() => undefined).catch((e: unknown) => e);
    expect((error as AccessLayerError).code).toBe("USER_REJECTED");
    expect((error as AccessLayerError).message).toMatch(/Click Connect wallet/);
    expect(connection.hasSession).toBe(false);
  });

  it("an expired QR code says to get a new one, without the library's own text", async () => {
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("expire")));
    const error = await connection.pair(() => undefined).catch((e: unknown) => e);
    expect((error as AccessLayerError).code).toBe("WALLET_NOT_CONNECTED");
    expect((error as AccessLayerError).message).toBe(PAIRING_FAILED_MESSAGE);
  });

  it("before pairing, has no account and refuses to send", async () => {
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve")));
    expect(await connection.request({ method: "eth_accounts" })).toEqual([]);
    const error = await connection.request({ method: "eth_sendTransaction", params: [{}] }).catch((e: unknown) => e);
    expect((error as AccessLayerError).code).toBe("WALLET_NOT_CONNECTED");
  });

  it("sends requests on the configured chain and reports the chain in hex", async () => {
    const { fake, connection } = await paired();
    const wallet = new Eip1193Wallet(connection);
    expect(await wallet.getChainId()).toBe(11155111);
    expect(await wallet.getAccount()).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    expect(fake.requests.every((r) => r.chain === "eip155:11155111")).toBe(true);
  });

  it("a method the phone did not approve is refused here with what to do instead, never sent to the phone", async () => {
    const { fake, connection } = await paired();
    expect(connection.approvedMethods).toBeNull(); // this phone listed none: every asked-for method is tried
    fake.session = { ...fake.session, namespaces: { eip155: { methods: ["eth_sendTransaction"] } } };
    expect(connection.approvedMethods).toEqual(["eth_sendTransaction"]);
    const error = (await connection.request({ method: "eth_signTypedData_v4", params: ["0x", "{}"] }).catch((e: unknown) => e)) as AccessLayerError;
    expect(error.code).toBe("UNSUPPORTED_METHOD");
    expect(error.message).toMatch(/did not allow this kind of request when it connected, so nothing was sent\. Choose another wallet/);
    expect(fake.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(false);
    await connection.request({ method: "eth_sendTransaction", params: [{}] });
    expect(fake.requests.map((r) => r.method)).toContain("eth_sendTransaction");
  });

  it("chain change events reach the wallet adapter in hex", async () => {
    const { fake, connection } = await paired();
    const wallet = new Eip1193Wallet(connection);
    const chains: number[] = [];
    const stop = wallet.onChainChanged((c) => chains.push(c));
    fake.emit("chainChanged", 1);
    fake.emit("chainChanged", "eip155:11155111");
    stop();
    fake.emit("chainChanged", 5);
    expect(chains).toEqual([1, 11155111]);
  });

  it("Disconnect ends the session and listeners hear there is no account", async () => {
    const { fake, connection } = await paired();
    const wallet = new Eip1193Wallet(connection);
    const accounts: (string | null)[] = [];
    wallet.onAccountsChanged((a) => accounts.push(a));
    const ended = vi.fn();
    connection.onDisconnect(ended);
    await wallet.disconnect(); // wallet_revokePermissions
    expect(fake.disconnected).toBe(true);
    expect(connection.hasSession).toBe(false);
    expect(accounts).toEqual([null]);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("a session ended from the phone is announced once, even though both end events fire", async () => {
    const { fake, connection } = await paired();
    const ended = vi.fn();
    connection.onDisconnect(ended);
    fake.session = undefined;
    fake.emit("session_delete", { topic: "t" });
    fake.emit("disconnect", {});
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("reads such as a balance go to the RPC server, never to the phone", async () => {
    const rpc = fakeRpc();
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake, { fetch: rpc.fetch }));
    await connection.pair(() => undefined);
    const wallet = new Eip1193Wallet(connection);
    expect(await wallet.getBalance(ACCOUNT as `0x${string}`)).toBe(10n ** 18n);
    expect(rpc.calls.map((c) => c.method)).toEqual(["eth_getBalance"]);
    expect(rpc.calls[0]!.url).toBe(walletConnectRpcUrl(11155111, PROJECT_ID)); // no RPC URL set: WalletConnect's service
    expect(fake.requests.some((r) => r.method === "eth_getBalance")).toBe(false);
    await connection.request({ method: "eth_sendTransaction", params: [{}] });
    expect(fake.requests.map((r) => r.method)).toContain("eth_sendTransaction"); // transactions still go to the phone
    expect(rpc.calls).toHaveLength(1);
  });

  it("uses the network's own RPC URL for reads when there is one", async () => {
    const rpc = fakeRpc();
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve"), { fetch: rpc.fetch, rpcUrl: "https://rpc.example/sepolia" }));
    await connection.pair(() => undefined);
    await connection.request({ method: "eth_blockNumber" });
    expect(rpc.calls[0]!.url).toBe("https://rpc.example/sepolia");
  });

  it("reads go to readUrl (the chat server's relay) when it is set, while the phone keeps the node's address", async () => {
    const rpc = fakeRpc();
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake, { fetch: rpc.fetch, rpcUrl: "https://rpc.example/sepolia", readUrl: "http://127.0.0.1:8000/rpc" }));
    await connection.pair(() => undefined);
    await connection.request({ method: "eth_blockNumber" });
    expect(rpc.calls[0]!.url).toBe("http://127.0.0.1:8000/rpc");
  });

  it("a read refused with the app's own message (the relay's) keeps that message", async () => {
    const own = new AccessLayerError("NETWORK_RELAY", "The network could not be reached through your proxy. Start Tor, then try again.");
    const rpc = fakeRpc(() => own);
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve"), { fetch: rpc.fetch }));
    await connection.pair(() => undefined);
    const error = await connection.request({ method: "eth_getBalance", params: [ACCOUNT, "latest"] }).catch((e: unknown) => e);
    expect(error).toBe(own);
  });

  it("a read the network cannot answer says so, without the raw error text", async () => {
    const rpc = fakeRpc(() => new TypeError("Failed to fetch"));
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve"), { fetch: rpc.fetch }));
    await connection.pair(() => undefined);
    const error = await connection.request({ method: "eth_getBalance", params: [ACCOUNT, "latest"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccessLayerError);
    expect((error as AccessLayerError).code).toBe("DISCONNECTED");
    expect((error as AccessLayerError).message).toBe(READ_FAILED_MESSAGE);
  });

  it("an RPC error such as a revert keeps its code, like an injected wallet's error", async () => {
    const rpc = fakeRpc(() => ({ error: { code: 3, message: "execution reverted", data: "0x08c379a0" } }));
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve"), { fetch: rpc.fetch }));
    await connection.pair(() => undefined);
    const error = (await connection.request({ method: "eth_estimateGas", params: [{}] }).catch((e: unknown) => e)) as { code?: unknown; data?: unknown };
    expect(error.code).toBe(3);
    expect(error.data).toBe("0x08c379a0");
  });

  it("asks the phone to sign a limit order's typed data", async () => {
    const { fake, connection } = await paired();
    expect(WALLETCONNECT_METHODS).toContain("eth_signTypedData_v4");
    await connection.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, "{}"] });
    expect(fake.requests.map((r) => r.method)).toEqual(["eth_signTypedData_v4"]);
  });

  it("event reads (eth_getLogs) go to the RPC server, never to the phone", async () => {
    const rpc = fakeRpc(() => ({ result: [] }));
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake, { fetch: rpc.fetch, readUrl: "http://127.0.0.1:8000/rpc" }));
    await connection.pair(() => undefined);
    expect(await connection.request({ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x1" }] })).toEqual([]);
    expect(rpc.calls.map((c) => c.method)).toEqual(["eth_getLogs"]);
    expect(fake.requests).toHaveLength(0);
  });

  it.each(["wallet_requestExecutionPermissions", "wallet_getSupportedExecutionPermissions", "wallet_getGrantedExecutionPermissions"])(
    "%s (automatic payments) says MetaMask is needed, and reaches neither the phone nor the network",
    async (method) => {
      const rpc = fakeRpc();
      const fake = new FakeUniversalProvider("approve");
      const connection = await WalletConnectConnection.open(options(fake, { fetch: rpc.fetch }));
      await connection.pair(() => undefined);
      const error = (await connection.request({ method, params: [] }).catch((e: unknown) => e)) as AccessLayerError;
      expect(error).toBeInstanceOf(AccessLayerError);
      expect(error.code).toBe("UNSUPPORTED_METHOD");
      expect(error.message).toBe(AUTOMATIC_PAYMENTS_NEED_METAMASK_MESSAGE);
      expect(rpc.calls).toHaveLength(0);
      expect(fake.requests).toHaveLength(0);
    },
  );

  it("wallet_watchAsset tells the user to add the token in the wallet app", async () => {
    const rpc = fakeRpc();
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake, { fetch: rpc.fetch }));
    await connection.pair(() => undefined);
    const token = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
    const params = { type: "ERC20", options: { address: token, symbol: "USDC", decimals: 6 } } as unknown as readonly unknown[];
    const error = (await connection.request({ method: "wallet_watchAsset", params }).catch((e: unknown) => e)) as AccessLayerError;
    expect(error.code).toBe("UNSUPPORTED_METHOD");
    expect(error.message).toContain("Add the token in your wallet app instead");
    expect(error.message).toContain(token);
    expect(rpc.calls).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  it("any other method neither the phone nor the network answers is refused with a clear message", async () => {
    const rpc = fakeRpc();
    const connection = await WalletConnectConnection.open(options(new FakeUniversalProvider("approve"), { fetch: rpc.fetch }));
    await connection.pair(() => undefined);
    const error = (await connection.request({ method: "personal_sign", params: ["0x00", ACCOUNT] }).catch((e: unknown) => e)) as AccessLayerError;
    expect(error.code).toBe("UNSUPPORTED_METHOD");
    expect(error.message).toBe(PHONE_UNSUPPORTED_MESSAGE);
    expect(rpc.calls).toHaveLength(0);
  });

  it("a phone that does not answer wallet_getCapabilities is treated as no batches, not waited on", async () => {
    vi.useFakeTimers();
    try {
      const { fake, connection } = await paired();
      fake.request = async (args, chain) => {
        fake.requests.push({ ...args, chain });
        return new Promise(() => undefined); // the phone's app is in the background
      };
      const wallet = new Eip1193Wallet(connection);
      const support = wallet.getAtomicBatchSupport(ACCOUNT as `0x${string}`, 11155111);
      await vi.advanceTimersByTimeAsync(CAPABILITIES_TIMEOUT_MS);
      expect(await support).toBe("none");
      expect(fake.requests.map((r) => r.method)).toEqual(["wallet_getCapabilities"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closing the dialog stops waiting for a scan", async () => {
    const fake = new FakeUniversalProvider("approve");
    const connection = await WalletConnectConnection.open(options(fake));
    connection.cancelPairing();
    expect(fake.aborted).toBe(true);
  });
});
