import type { Eip1193Provider } from "../../wallets/browser/eip1193-wallet.js";

/**
 * EIP-1193 `request` over HTTP JSON-RPC. Used for tests and read-only verification against a node
 * such as local Anvil. It holds no keys; `eth_sendTransaction` only works for accounts the node
 * itself has unlocked (Anvil dev accounts), which is why it is only used in local tests.
 */
export function createJsonRpcTransport(url: string, fetchImpl: typeof fetch = fetch): Eip1193Provider {
  let id = 0;
  return {
    async request({ method, params }) {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params ?? [] }),
      });
      if (!res.ok) throw Object.assign(new Error(`RPC HTTP ${res.status}`), { code: -32000 });
      const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
      if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code });
      return body.result ?? null;
    },
  };
}
