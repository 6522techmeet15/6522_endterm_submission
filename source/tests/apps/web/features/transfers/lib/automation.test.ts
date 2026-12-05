import { describe, expect, it } from "vitest";
import { APP_RPC_URL, directRelay, hasUntrustedText, RELAY_DOWN_MESSAGE, RELAY_FAILED_MESSAGE, RELAY_PRIVATE_MESSAGE, RELAY_PRIVATE_SEND_MESSAGE, relayFetch } from "@/features/transfers/lib/automation";
import { CHAT_SERVER_ORIGIN, NETWORK } from "@/lib/config";
import { DelegationRedeemer } from "../../../../../../packages/adapters/wallets/session/delegation-redeemer.js";
import { DELEGATION_FRAMEWORK } from "../../../../../../packages/shared/config/delegation.js";
import { AccessLayerError, toErrorInfo } from "../../../../../../packages/shared/errors/errors.js";

const PROXY_DOWN = "The network could not be reached through your proxy (LLM_PROXY_URL), so nothing was sent. Start the proxy (for Tor, start Tor) or fix LLM_PROXY_URL in .env, then try again.";

/** A fake chat server relay: records each request, answers with `reply(method)` (a Response, or an error to throw). */
function fakeRelay(reply: (method: string) => Response | Error = () => Response.json({ jsonrpc: "2.0", id: 1, result: "0xde0b6b3a7640000" })) {
  const calls: { url: string; token: string | null; method: string }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = (JSON.parse(String(init?.body)) as { method: string }).method;
    calls.push({ url: String(url), token: new Headers(init?.headers).get("X-Chat-Token"), method });
    const out = reply(method);
    if (out instanceof Error) throw out;
    return out;
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("the app's network requests go through the chat server's relay", () => {
  it("the app's RPC address is the chat server's /rpc for the page's network, never a node", () => {
    expect(APP_RPC_URL).toBe(`${CHAT_SERVER_ORIGIN}/rpc?network=sepolia`);
    expect(new URL(APP_RPC_URL).hostname).toBe("127.0.0.1");
  });

  it("automatic payments' reads go to the relay with the chat token", async () => {
    const relay = fakeRelay();
    const redeemer = new DelegationRedeemer({ rpcUrl: APP_RPC_URL, chainId: NETWORK.chainId, framework: DELEGATION_FRAMEWORK[NETWORK.key]!, fetchFn: relayFetch("chat-token-0123456789", relay.fetchImpl) });
    expect(await redeemer.balance("0x00000000000000000000000000000000000a11ce")).toBe(10n ** 18n);
    expect(relay.calls).toEqual([{ url: APP_RPC_URL, token: "chat-token-0123456789", method: "eth_getBalance" }]);
  });

  it("a refusal from the relay reaches the user as its own message (Tor down), not an unexpected error", async () => {
    const relay = fakeRelay(() => Response.json({ error: PROXY_DOWN, code: "PROXY_UNREACHABLE" }, { status: 502 }));
    const redeemer = new DelegationRedeemer({ rpcUrl: APP_RPC_URL, chainId: NETWORK.chainId, framework: DELEGATION_FRAMEWORK[NETWORK.key]!, fetchFn: relayFetch("t", relay.fetchImpl) });
    const error = await redeemer.balance("0x00000000000000000000000000000000000a11ce").catch((e: unknown) => e);
    expect(toErrorInfo(error)).toEqual({ code: "NETWORK_RELAY", message: PROXY_DOWN });
  });
});

describe("relayFetch", () => {
  const call = (f: typeof fetch) => f(APP_RPC_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "eth_chainId" }) });

  it("adds the chat token and keeps the request's own headers", async () => {
    let seen: Headers | null = null;
    const f = relayFetch("tok-0123456789abcdef", (async (_u: string | URL | Request, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return Response.json({ result: "0x1" });
    }) as typeof fetch);
    expect((await call(f)).ok).toBe(true);
    expect(seen!.get("X-Chat-Token")).toBe("tok-0123456789abcdef");
    expect(seen!.get("Content-Type")).toBe("application/json");
  });

  it("chat server not running: says to start it, never the raw error text", async () => {
    const error = await call(relayFetch("t", fakeRelay(() => new TypeError("Failed to fetch: secret detail")).fetchImpl)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccessLayerError);
    expect((error as AccessLayerError).message).toBe(RELAY_DOWN_MESSAGE);
  });

  it("a refusal without the chat server's message gets the general one; a long message is cut", async () => {
    const plain = await call(relayFetch("t", fakeRelay(() => new Response("<html>bad gateway</html>", { status: 502 })).fetchImpl)).catch((e: unknown) => e);
    expect((plain as AccessLayerError).message).toBe(RELAY_FAILED_MESSAGE);
    const long = await call(relayFetch("t", fakeRelay(() => Response.json({ error: "x".repeat(1000) }, { status: 429 })).fetchImpl)).catch((e: unknown) => e);
    expect((long as AccessLayerError).message).toHaveLength(300);
  });

  it("a timeout (abort) is passed on unchanged, so the caller's own timeout handling still works", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    const error = await call(relayFetch("t", fakeRelay(() => abort).fetchImpl)).catch((e: unknown) => e);
    expect(error).toBe(abort);
  });
});

describe("hasUntrustedText", () => {
  it("is true only for an unlisted token's own symbol or name with a value", () => {
    expect(hasUntrustedText({ ok: true, result: { tokens: [{ symbol: null, untrustedSymbol: "USDC​" }] } })).toBe(true);
    expect(hasUntrustedText({ ok: true, result: { token: { untrustedName: "Claim at evil.example" } } })).toBe(true);
  });

  it("ignores the model's own note, empty fields and app bookkeeping", () => {
    expect(hasUntrustedText({ ok: true, result: { review: { untrustedAgentNote: "Paying Eight as asked" } } })).toBe(false);
    expect(hasUntrustedText({ ok: true, result: { tokens: [{ symbol: "USDC", untrustedSymbol: null, untrustedName: "" }] } })).toBe(false);
    expect(hasUntrustedText({ ok: true, result: { untrustedTokenAck: { digest: "0x1" } } })).toBe(false);
    expect(hasUntrustedText(null)).toBe(false);
  });
});


describe("relayFetch and the private connection (#260)", () => {
  const body = JSON.stringify({ method: "eth_chainId" });

  it("says a payment never goes without the private connection, even with the note's OK", async () => {
    const fetchImpl = (async () => Response.json({ error: "server words", code: "PRIVATE_CONNECTION", reason: "down", send: true }, { status: 503 })) as unknown as typeof fetch;
    directRelay.allowed = true;
    try {
      const error = await relayFetch("t", fetchImpl)(APP_RPC_URL, { method: "POST", body }).catch((e: unknown) => e);
      expect(toErrorInfo(error)).toEqual({ code: "NETWORK_RELAY", message: RELAY_PRIVATE_SEND_MESSAGE });
    } finally {
      directRelay.allowed = false;
    }
  });

  it("asks to go directly only after the user's click, and says so in plain words when it is down", async () => {
    const headers: (string | null)[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      headers.push(new Headers(init?.headers).get("X-Allow-Direct"));
      return Response.json({ error: "server words", code: "PRIVATE_CONNECTION", reason: "down" }, { status: 503 });
    }) as unknown as typeof fetch;
    let told = 0;
    const tell = () => void told++;
    directRelay.onDown.add(tell);
    try {
      const error = await relayFetch("t", fetchImpl)(APP_RPC_URL, { method: "POST", body }).catch((e: unknown) => e);
      expect(toErrorInfo(error)).toEqual({ code: "NETWORK_RELAY", message: RELAY_PRIVATE_MESSAGE });
      expect(told).toBe(1); // the note under the chat box shows at once
      directRelay.allowed = true;
      await relayFetch("t", fetchImpl)(APP_RPC_URL, { method: "POST", body }).catch(() => undefined);
      expect(headers).toEqual([null, "1"]);
    } finally {
      directRelay.allowed = false;
      directRelay.onDown.delete(tell);
    }
  });
});
