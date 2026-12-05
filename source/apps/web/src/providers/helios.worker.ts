/**
 * Helios in its own thread. Its WebAssembly checks thousands of BLS signatures while it syncs (about 30 s on
 * Sepolia), which froze the page when it ran on the main thread. The page's CSP is a <meta> tag and does not
 * cover workers, so this worker enforces the same rule itself: it can reach only the chat server's /light/
 * routes (with the chat token) and data: URLs (its own WebAssembly). Nothing else leaves this thread.
 */
import { createHeliosProvider } from "@a16z/helios";
import { withChatToken } from "#packages/adapters/wallets/browser/cross-checked.js";
import type { Eip1193Provider } from "#packages/adapters/wallets/browser/eip1193-wallet.js";

export type HeliosStart = { kind: "start"; network: string; prefix: string; token: string };
export type HeliosRequest = { kind: "request"; id: number; method: string; params?: readonly unknown[] };
export type HeliosMessage =
  | { kind: "synced" }
  | { kind: "failed"; reason: string }
  | { kind: "reply"; id: number; result?: unknown; error?: string };

const post = (m: HeliosMessage) => (self as unknown as Worker).postMessage(m);
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
let helios: Eip1193Provider | null = null;

self.onmessage = async ({ data }: MessageEvent<HeliosStart | HeliosRequest>) => {
  if (data.kind === "start") {
    const plain = fetch.bind(globalThis);
    const withToken = withChatToken(plain, data.prefix, data.token);
    globalThis.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      // error-message-ok: never shown; the page falls back to the relay when Helios fails
      if (!url.startsWith(data.prefix) && !url.startsWith("data:")) return Promise.reject(new Error("The light client may reach only the chat server."));
      return withToken(input, init);
    };
    try {
      const nodes = { consensusRpc: `${data.prefix}consensus`, executionRpc: `${data.prefix}execution` };
      const h = await createHeliosProvider({ ...nodes, network: data.network as "sepolia" }, "ethereum");
      await h.waitSynced();
      helios = h as Eip1193Provider;
      post({ kind: "synced" });
    } catch (e) {
      post({ kind: "failed", reason: reason(e) });
    }
    return;
  }
  try {
    // error-message-ok: never shown; preferWhenReady falls back to the relay
    if (!helios) throw new Error("The light client has not synced.");
    post({ kind: "reply", id: data.id, result: await helios.request({ method: data.method, ...(data.params ? { params: data.params } : {}) }) });
  } catch (e) {
    post({ kind: "reply", id: data.id, error: reason(e) });
  }
};
