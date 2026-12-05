import { createChanges } from "@/lib/utils";

/**
 * Debug mode only: every request the page sends (fetch, and the wallet's EIP-1193 calls) and, polled
 * from the chat server's and document reader's GET /debug/network, every request those servers send
 * (model provider, RPC node, link checks, Tor check) or answer. Kept in this tab's memory only.
 * Before the chat server says whether debug mode is on, requests are kept; they are dropped if it is off.
 */

export type NetSource = "Page" | "Wallet" | "Chat server" | "Document reader";
export type NetEntry = {
  key: string;
  source: NetSource;
  /** "out": this side sent it; "in": a server answered it. */
  dir: "out" | "in";
  /** Who was asked: a server's name, a model provider, "RPC node"… */
  service: string;
  method: string;
  url: string;
  host?: string | null;
  /** The address:port the connection went to (the proxy's, when it went through one). */
  peer?: string | null;
  route?: string;
  http?: string;
  status?: number;
  ms?: number | null;
  at: number;
  error?: string;
  request_id?: number | null;
  client?: string | null;
  local?: string | null;
  request_headers?: Record<string, string>;
  request_body?: unknown;
  response_headers?: Record<string, string>;
  response_body?: unknown;
  /** Transactions this request sent: their receipts show next to it. */
  txs?: string[];
};
export type ServerInfo = {
  name: string;
  address?: string;
  pid?: number;
  egress?: { route?: string; went_direct?: boolean; tor?: { route?: string; is_tor?: boolean; exit_ip?: string | null } | null };
  model?: { provider?: string; model?: string | null; company?: string; via?: string | null; runs_locally?: boolean; route?: string; base_url?: string | null; own_process?: boolean };
  /** Why the last poll failed (not running, not in debug mode, refused). */
  error?: string;
};
export type PollTarget = { name: NetSource; origin: string; tokenHeader: string; token: string };

/** What ran outside a chat turn (or after it): schedules, Pay now, wallet requests, limit orders, transfers, receipts. */
export type BgSource = "Schedule" | "Pay now" | "Revoke" | "Wallet request" | "Limit order" | "Transfer" | "Receipt";
export type BgEvent = {
  key: string;
  at: number;
  source: BgSource;
  /** The permission, request, order or transfer id; the transaction hash for a receipt. */
  id: string;
  title: string;
  state: string;
  /** true: done or confirmed; false: failed or refused; null: still going. */
  ok: boolean | null;
  /** Transactions this event sent or points to (their receipts are looked up). */
  txs: string[];
  data: unknown;
};
/** Reads a transaction's receipt from the app's own node (null: not mined yet). */
export type ReceiptLookup = (hash: string) => Promise<Record<string, unknown> | null>;

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const TX_KEYS = new Set(["txHash", "transactionHash", "hash", "txhash"]);
const RECEIPT_POLL_MS = 4000;
const RECEIPT_TRIES = 60;
const MAX_BACKGROUND = 1000;

/** Transaction hashes in a value: fields named txHash / transactionHash / hash. */
export function txHashes(value: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (!value || typeof value !== "object" || depth > 8) return out;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && TX_KEYS.has(k) && TX_HASH.test(v)) out.add(v.toLowerCase());
    else if (v && typeof v === "object") txHashes(v, out, depth + 1);
  }
  return out;
}

/** The hashes a JSON-RPC call sent: eth_sendTransaction / eth_sendRawTransaction results, and receipts in wallet_getCallsStatus. */
function sentHashes(method: string | undefined, result: unknown): string[] {
  if ((method === "eth_sendTransaction" || method === "eth_sendRawTransaction") && typeof result === "string" && TX_HASH.test(result)) return [result.toLowerCase()];
  return method === "wallet_getCallsStatus" || method === "wallet_sendCalls" ? [...txHashes(result)] : [];
}

const MAX_ENTRIES = 1500;
const MAX_BODY = 200_000;
const SECRET_HEADERS = new Set(["x-chat-token", "x-reader-token", "authorization", "cookie"]);

export function parseBody(text: string | null | undefined): unknown {
  if (text === null || text === undefined || text === "") return null;
  if (text.length > MAX_BODY) return `${text.slice(0, MAX_BODY)}… (cut: ${text.length} characters)`;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function requestBody(body: BodyInit | null | undefined): unknown {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return parseBody(body);
  if (body instanceof FormData) return `(form data: ${[...body.keys()].join(", ")})`;
  if (body instanceof Blob) return `(file: ${body.type || "binary"}, ${body.size} bytes)`;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `(binary, ${body.byteLength} bytes)`;
  if (body instanceof URLSearchParams) return body.toString();
  return "(stream)";
}

function headersOf(h: HeadersInit | Headers | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(h ?? {}).forEach((v, k) => (out[k] = SECRET_HEADERS.has(k.toLowerCase()) ? "(removed)" : v));
  return out;
}

export class NetLog {
  /** null: not known yet (kept); false: debug mode is off (nothing kept). */
  #enabled: boolean | null = null;
  entries: NetEntry[] = [];
  servers = new Map<NetSource, ServerInfo>();
  readonly changes = createChanges();
  #seq = 0;
  #since = new Map<NetSource, { pid: number | undefined; seq: number }>();
  #names: [string, NetSource][] = [];
  /** The fetch polls use, so the log does not fill with its own requests. */
  #raw: typeof fetch = (...a) => fetch(...a);
  #polling = false;
  background: BgEvent[] = [];
  /** Transaction hash (lower case) to its receipt, or null while it is not mined. */
  receipts = new Map<string, Record<string, unknown> | null>();
  #last = new Map<string, string>();
  #lookup: ReceiptLookup | null = null;

  /** The page's fetch without the recording (for the debug view's own lookups). */
  get rawFetch(): typeof fetch {
    return this.#raw;
  }

  get enabled(): boolean {
    return this.#enabled === true;
  }

  setEnabled(on: boolean): void {
    this.#enabled = on;
    if (!on) this.entries = [];
    this.changes.notify();
  }

  /** Names a page request by the server it goes to (by origin). */
  name(origin: string, source: NetSource): void {
    this.#names.push([new URL(origin).origin, source]);
  }

  #add(entry: Omit<NetEntry, "key">): NetEntry {
    const full = { key: `${entry.source}:${++this.#seq}`, ...entry } as NetEntry;
    if (this.#enabled === false) return full;
    this.entries = [...this.entries.slice(-(MAX_ENTRIES - 1)), full];
    this.changes.notify();
    return full;
  }

  #update(entry: NetEntry, patch: Partial<NetEntry>): void {
    Object.assign(entry, patch);
    this.entries = [...this.entries];
    this.changes.notify();
  }

  clear(): void {
    this.entries = [];
    this.changes.notify();
  }

  clearBackground(): void {
    this.background = [];
    this.changes.notify();
  }

  setReceiptLookup(lookup: ReceiptLookup): void {
    this.#lookup = lookup;
  }

  /** An event of something that ran in the background. `dedupe`: only when its state changed since the last one. */
  track(source: BgSource, id: string, title: string, state: string, ok: boolean | null, data: unknown, dedupe = true): void {
    if (this.#enabled === false) return;
    const key = `${source}:${id}`;
    if (dedupe && this.#last.get(key) === state) return;
    this.#last.set(key, state);
    const txs = [...txHashes(data)];
    this.background = [...this.background.slice(-(MAX_BACKGROUND - 1)), { key: `${key}:${++this.#seq}`, at: Date.now(), source, id, title, state, ok, txs, data: plain(data) }];
    this.changes.notify();
    for (const h of txs) this.watchTx(h, `${source}: ${title}`);
  }

  /** Looks up a sent transaction's receipt on the app's own node until it is mined (debug mode only). */
  watchTx(hash: string, origin: string): void {
    const h = hash.toLowerCase();
    if (this.#enabled !== true || !this.#lookup || this.receipts.has(h)) return;
    this.receipts.set(h, null);
    const lookup = this.#lookup;
    void (async () => {
      for (let i = 0; i < RECEIPT_TRIES; i++) {
        const receipt = await lookup(h).catch(() => null);
        if (receipt) {
          this.receipts.set(h, receipt);
          const ok = receipt["status"] === "0x1" || receipt["status"] === 1 || receipt["status"] === "success";
          const block = Number(receipt["blockNumber"] ?? NaN);
          const gas = Number(receipt["gasUsed"] ?? NaN);
          this.track("Receipt", h, `${origin} · block ${Number.isNaN(block) ? "?" : block} · gas ${Number.isNaN(gas) ? "?" : gas}`, ok ? "success" : "reverted", ok, receipt);
          return;
        }
        await new Promise((r) => setTimeout(r, RECEIPT_POLL_MS));
      }
      this.track("Receipt", h, `${origin}: no receipt after ${(RECEIPT_TRIES * RECEIPT_POLL_MS) / 60000} minutes`, "not found", false, { hash: h });
    })();
  }

  #sent(entry: NetEntry, method: string | undefined, result: unknown): void {
    const hashes = sentHashes(method, result);
    if (!hashes.length) return;
    this.#update(entry, { txs: [...new Set([...(entry.txs ?? []), ...hashes])] });
    for (const h of hashes) this.watchTx(h, `${entry.source} ${method}`);
  }

  /** A fetch that records each request: target, headers (secrets removed), the exact bodies, status, time. */
  wrapFetch(inner: typeof fetch): typeof fetch {
    this.#raw = inner;
    return async (input, init) => {
      if (this.#enabled === false) return inner(input, init);
      const req = input instanceof Request ? input : null;
      const url = new URL(req ? req.url : String(input), globalThis.location?.href);
      const started = performance.now();
      const entry = this.#add({
        source: "Page",
        dir: "out",
        service: this.#names.find(([o]) => o === url.origin)?.[1] ?? url.host,
        method: (init?.method ?? req?.method ?? "GET").toUpperCase(),
        url: url.toString(),
        host: url.host,
        at: Date.now(),
        request_headers: headersOf(init?.headers ?? req?.headers),
        request_body: requestBody(init?.body),
      });
      try {
        const response = await inner(input, init);
        this.#update(entry, { status: response.status, ms: Math.round(performance.now() - started), response_headers: headersOf(response.headers) });
        response
          .clone()
          .text()
          .then((text) => {
            const body = parseBody(text);
            this.#update(entry, { response_body: body });
            // JSON-RPC, one call or a batch: each call's result by its id.
            const calls = (Array.isArray(entry.request_body) ? entry.request_body : [entry.request_body]) as ({ id?: unknown; method?: string } | null)[];
            const results = (Array.isArray(body) ? body : [body]) as ({ id?: unknown; result?: unknown } | null)[];
            for (const call of calls) this.#sent(entry, call?.method, (results.find((r) => r?.id === call?.id) ?? results[0])?.result);
          })
          .catch(() => {});
        return response;
      } catch (error) {
        this.#update(entry, { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error), ms: Math.round(performance.now() - started) });
        throw error;
      }
    };
  }

  /** The wallet (`service`: its name): each EIP-1193 request with its params and exact result or error. */
  wrapProvider<P extends { request(args: { method: string; params?: unknown }): Promise<unknown> }>(provider: P, service = "Wallet"): P {
    return new Proxy(provider, {
      get: (target, prop) => {
        if (prop !== "request") {
          // Read on the wallet itself: a class with private fields (WalletConnectConnection) refuses a proxy as `this`.
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        }
        return async (args: { method: string; params?: unknown }) => {
          const started = performance.now();
          const entry = this.#add({ source: "Wallet", dir: "out", service, method: "EIP-1193", url: args.method, at: Date.now(), request_body: args });
          try {
            const result = await target.request(args);
            this.#update(entry, { status: 200, ms: Math.round(performance.now() - started), response_body: result ?? null });
            this.#sent(entry, args.method, result);
            return result;
          } catch (error) {
            const e = error as { code?: number; message?: string };
            // error-message-ok: the wallet's own error, recorded as it was for the debug view, never shown as advice
            this.#update(entry, { ms: Math.round(performance.now() - started), error: `${e.code ?? ""} ${e.message ?? String(error)}`.trim(), response_body: error });
            throw error;
          }
        };
      },
    });
  }

  /** Asks each server for what it sent and answered since the last poll. */
  async poll(targets: readonly PollTarget[]): Promise<void> {
    // One poll at a time: two at once would both add the same entries.
    if (this.#polling) return;
    this.#polling = true;
    await Promise.all(
      targets.map(async (t) => {
        const last = this.#since.get(t.name);
        try {
          const response = await this.#raw(`${t.origin}/debug/network?since=${last?.seq ?? 0}`, { headers: t.token ? { [t.tokenHeader]: t.token } : {} });
          if (!response.ok)
            throw new Error(
              response.status === 404
                ? "This server is not in debug mode, or runs an older version. Set app.debug = true in ethps.local.toml, then restart it."
                : `This server refused the network log (status ${response.status}). Check that the page's token matches the server's, then reload.`,
            );
          const data = (await response.json()) as ServerInfo & { server?: ServerInfo; entries?: (Omit<NetEntry, "key" | "source"> & { seq: number })[] };
          const pid = data.server?.pid;
          // A restarted server counts from 1 again.
          const fresh = last && last.pid !== pid ? 0 : (last?.seq ?? 0);
          const entries = (data.entries ?? []).filter((e) => e.seq > fresh);
          this.servers.set(t.name, { ...data.server, name: data.server?.name ?? t.name, ...(data.egress ? { egress: data.egress } : {}), ...(data.model ? { model: data.model } : {}) });
          this.#since.set(t.name, { pid, seq: Math.max(fresh, ...entries.map((e) => e.seq)) });
          if (entries.length && this.#enabled !== false) {
            const have = new Set(this.entries.map((e) => e.key));
            const added = entries.map((e) => ({ ...e, key: `${t.name}#${pid}:${e.seq}`, source: t.name }) as NetEntry).filter((e) => !have.has(e.key));
            this.entries = [...this.entries, ...added].sort((a, b) => a.at - b.at).slice(-MAX_ENTRIES);
          }
        } catch (error) {
          this.servers.set(t.name, { ...this.servers.get(t.name), name: t.name, address: new URL(t.origin).host, error: error instanceof Error ? error.message : String(error) });
        }
      }),
    );
    this.#polling = false;
    this.changes.notify();
  }
}

/** A JSON-safe copy (bigint as text) so a record can be shown and copied. */
function plain(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
  } catch {
    return String(value);
  }
}

/** The page's one network log. */
export const netLog = new NetLog();
