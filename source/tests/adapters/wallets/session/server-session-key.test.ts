import { describe, expect, it } from "vitest";
import { ServerSessionKeyStore } from "../../../../packages/adapters/wallets/session/server-session-key.js";
import type { Address, Hex } from "../../../../packages/core/wallet/types.js";

const BASE = "http://127.0.0.1:8000";
const TOKEN = "chat-token-abc";
const ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const SESSION = "0x2db7454eed824ECeF72895172DbE8C8fd23c7Acf" as Address;
const CHAIN = 11_155_111;

/** A request body as the fake server parses it (JSON; the fields a test reads). */
interface Body {
  readonly account: string;
  readonly chainId: number;
  readonly transaction: Record<string, unknown>;
  readonly typedData: { readonly message: Record<string, unknown> };
}

interface Captured {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Body;
}

/** A fake chat server: records each request and answers from `routes` (path without the leading slash). */
function fakeServer(routes: Record<string, (body: Body) => unknown>): { fetchFn: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.slice(1);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url, method: init?.method ?? "GET", headers, body });
    const handler = routes[path];
    if (!handler) return { ok: false, status: 404, json: async () => ({ error: "no such route" }) } as unknown as Response;
    return { ok: true, status: 200, json: async () => handler(body) } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const INFO = { address: SESSION, account: ACCOUNT.toLowerCase(), chainId: CHAIN, createdAt: 1 };

function storeWith(routes: Record<string, (body: Body) => unknown>) {
  const { fetchFn, calls } = fakeServer(routes);
  return { store: new ServerSessionKeyStore({ baseUrl: BASE, token: TOKEN, fetchFn }), calls };
}

describe("ServerSessionKeyStore", () => {
  it("creates a key on the server and returns a signer with the server's address, never a private key", async () => {
    const { store, calls } = storeWith({ "session-keys/create": () => ({ key: INFO }) });
    const key = await store.create(ACCOUNT, CHAIN);
    expect(key.address).toBe(SESSION);
    expect((key as unknown as { privateKey?: unknown }).privateKey).toBeUndefined();
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/session-keys/create`, body: { account: ACCOUNT, chainId: CHAIN } });
    expect(calls[0]!.headers["x-chat-token"]).toBe(TOKEN);
  });

  it("load returns null when the server has no key, and a signer when it has one", async () => {
    const empty = storeWith({ "session-keys/info": () => ({ key: null }) });
    expect(await empty.store.load(ACCOUNT, CHAIN)).toBeNull();

    const present = storeWith({ "session-keys/info": () => ({ key: INFO }) });
    const key = await present.store.load(ACCOUNT, CHAIN);
    expect(key?.signer.address).toBe(SESSION);
  });

  it("forwards a transaction with bigints serialised as hex (JSON holds no bigint) and returns the raw", async () => {
    let seen: Body | undefined;
    const { store, calls } = storeWith({
      "session-keys/info": () => ({ key: INFO }),
      "session-keys/sign-transaction": (body) => ((seen = body), { raw: "0xraw", hash: "0xhash" }),
    });
    const key = await store.load(ACCOUNT, CHAIN);
    const raw = await key!.signer.signTransaction({
      to: "0x1111111111111111111111111111111111111111" as Hex,
      value: 5n, data: "0x" as Hex, nonce: 0, gas: 21000n,
      maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, chainId: CHAIN, type: "eip1559",
    } as never);
    expect(raw).toBe("0xraw");
    const sent = calls.find((c) => c.url.endsWith("/sign-transaction"))!.body;
    expect(sent).toMatchObject({ account: ACCOUNT.toLowerCase(), chainId: CHAIN });
    // bigints arrive as 0x-hex strings; the plain JSON round-trip proves none leaked through as bigint
    expect(sent.transaction.gas).toBe("0x5208");
    expect(sent.transaction.maxFeePerGas).toBe("0x3b9aca00");
    expect(sent.transaction.value).toBe("0x5");
    expect(typeof seen!.transaction.nonce).toBe("number");
  });

  it("refuses to sign a transaction that viem did not finish filling", async () => {
    const { store } = storeWith({ "session-keys/info": () => ({ key: INFO }) });
    const key = await store.load(ACCOUNT, CHAIN);
    await expect(
      key!.signer.signTransaction({ to: "0x1111111111111111111111111111111111111111" as Hex } as never),
    ).rejects.toThrow(/gas|maxFeePerGas|nonce|missing/i);
  });

  it("forwards typed data (bigint salt serialised) and returns the signature", async () => {
    const { store, calls } = storeWith({
      "session-keys/info": () => ({ key: INFO }),
      "session-keys/sign-typed-data": () => ({ signature: "0xsig" }),
    });
    const key = await store.load(ACCOUNT, CHAIN);
    const sig = await key!.signer.signTypedData({
      domain: { chainId: CHAIN, name: "DelegationManager", version: "1", verifyingContract: "0x3333333333333333333333333333333333333333" as Hex },
      types: { Thing: [{ name: "salt", type: "uint256" }] },
      primaryType: "Thing",
      message: { salt: 1234567890123456789n },
    } as never);
    expect(sig).toBe("0xsig");
    const sent = calls.find((c) => c.url.endsWith("/sign-typed-data"))!.body;
    expect(sent.typedData.message.salt).toBe("0x112210f47de98115");
  });

  it("lists keys and removes one", async () => {
    const { store, calls } = storeWith({
      "session-keys": () => ({ keys: [INFO] }),
      "session-keys/remove": () => ({ removed: true }),
    });
    expect((await store.list()).map((k) => k.address)).toEqual([SESSION]);
    await store.remove(ACCOUNT, CHAIN);
    expect(calls.find((c) => c.url.endsWith("/remove"))!.body).toEqual({ account: ACCOUNT, chainId: CHAIN });
  });

  it("surfaces a server error with its message", async () => {
    const { fetchFn } = (() => {
      const f = (async () => ({ ok: false, status: 400, json: async () => ({ error: "chainId mismatch" }) }) as unknown as Response) as unknown as typeof fetch;
      return { fetchFn: f };
    })();
    const store = new ServerSessionKeyStore({ baseUrl: BASE, token: TOKEN, fetchFn });
    await expect(store.create(ACCOUNT, CHAIN)).rejects.toThrow(/chainId mismatch/);
  });

  it("surfaces an unreachable server clearly", async () => {
    const fetchFn = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const store = new ServerSessionKeyStore({ baseUrl: BASE, token: TOKEN, fetchFn });
    await expect(store.load(ACCOUNT, CHAIN)).rejects.toThrow(/Could not reach the chat server/);
  });
});
