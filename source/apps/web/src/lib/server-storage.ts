import type { KeyValueStorage } from "./utils.js";

/**
 * The page's saved values (settings, proposals, permissions, limit orders) live in the chat server's
 * general.db (`/state`, the same token as /chat). All of them are read once before the page starts;
 * each change is kept here at once and sent on. The stores check every value again when they read it.
 */

/** Every key the page saves; the chat server (state_db.py) accepts only these. */
export const SAVED_KEYS: readonly string[] = [
  "ethps.proposals.v1",
  "ethps.automations.requests.v1",
  "ethps.preauth.grants.v1",
  "ethps.automation.enabled.v1",
  "ethps.agent-limit.v1",
  "ethps.budgets.v1",
  "ethps.spending.v1",
  "ethps.wallet-source.v1",
  "ethps.mcp.client.v1",
  "ethps.models.v1",
];
/** Limit orders: one key per network (limit-orders.ts). */
const LIMIT_ORDERS = /^ethps\.limit-orders\.[a-z0-9-]{1,32}\.v1$/;

export const isSavedKey = (key: string): boolean => SAVED_KEYS.includes(key) || LIMIT_ORDERS.test(key);

/** The part of the browser's localStorage the first load moves values out of. */
export type BrowserStorage = KeyValueStorage & { readonly length: number; key(index: number): string | null };

const tokenHeader = (token: string): Record<string, string> => (token ? { "X-Chat-Token": token } : {});
const UNREACHABLE = "Could not reach the chat server. Start it (./ethps start), then reload the page.";
const NOT_LOADED = "Your saved settings, proposals and permissions could not be loaded from the chat server";

export class ServerStorage implements KeyValueStorage {
  readonly #values: Map<string, string>;
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  /** Changes not sent yet, newest value per key (null: remove). */
  readonly #pending = new Map<string, string | null>();
  #sending: Promise<void> | null = null;
  #failing = false;
  /** Why the saved values could not be loaded, or null. Nothing is sent then, so the server's copy is never overwritten. */
  readonly loadError: string | null;
  /** Told once when a change could not be saved, and again only after a change was saved since. */
  onError: (message: string) => void = () => {};

  private constructor(url: string, token: string, fetchImpl: typeof fetch, values: Map<string, string>, loadError: string | null) {
    this.#url = url;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#values = values;
    this.loadError = loadError;
  }

  /**
   * Reads every saved value from `url` (the chat server's /state). On the first load after an update,
   * each value this browser still holds is sent once when the server has none, then removed from the
   * browser; the browser's other `ethps.` keys, except `keep`, are removed too.
   */
  static async load(url: string, token: string, fetchImpl: typeof fetch, browser: BrowserStorage | null, keep: readonly string[]): Promise<ServerStorage> {
    const values = new Map<string, string>();
    let loadError: string | null = null;
    try {
      const response = await fetchImpl(url, { headers: tokenHeader(token), redirect: "error" });
      const body = (await response.json().catch(() => null)) as { values?: unknown; error?: unknown } | null;
      if (!response.ok || typeof body?.values !== "object" || body.values === null) {
        loadError = `${NOT_LOADED} (${typeof body?.error === "string" ? body.error : `status ${response.status}`}). Changes last until you reload; start the chat server, then reload the page.`;
      } else {
        for (const [key, value] of Object.entries(body.values)) if (isSavedKey(key) && typeof value === "string") values.set(key, value);
      }
    } catch {
      loadError = `${NOT_LOADED}. ${UNREACHABLE}`;
    }
    const storage = new ServerStorage(url, token, fetchImpl, values, loadError);
    if (!loadError && browser) await storage.#moveFrom(browser, keep);
    return storage;
  }

  getItem(key: string): string | null {
    return this.#values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    // error-message-ok: a programming error; the stores catch it like blocked storage
    if (!isSavedKey(key)) throw new Error(`${key} is not a saved key: add it to SAVED_KEYS and to state_db.py`);
    this.#values.set(key, value);
    this.#send(key, value);
  }

  removeItem(key: string): void {
    if (!this.#values.delete(key)) return;
    this.#send(key, null);
  }

  /** Resolves once every change so far was answered. */
  async saved(): Promise<void> {
    while (this.#sending) await this.#sending;
  }

  async #moveFrom(browser: BrowserStorage, keep: readonly string[]): Promise<void> {
    try {
      const keys = Array.from({ length: browser.length }, (_, i) => browser.key(i)).filter((k): k is string => k !== null && k.startsWith("ethps.") && !keep.includes(k));
      for (const key of keys) {
        const value = browser.getItem(key);
        if (isSavedKey(key) && value !== null && !this.#values.has(key)) {
          if (!(await this.#request(key, value))) continue; // kept in the browser: tried again on the next load
          this.#values.set(key, value);
        }
        browser.removeItem(key);
      }
    } catch {
      // storage blocked: nothing to move
    }
  }

  #send(key: string, value: string | null): void {
    if (this.loadError) return;
    this.#pending.set(key, value);
    this.#sending ??= this.#sendAll();
  }

  async #sendAll(): Promise<void> {
    for (let next = this.#pending.entries().next(); !next.done; next = this.#pending.entries().next()) {
      const [key, value] = next.value;
      this.#pending.delete(key);
      await this.#request(key, value);
    }
    this.#sending = null;
  }

  /** True when the server saved it; otherwise the user is told once. */
  async #request(key: string, value: string | null): Promise<boolean> {
    let problem: string | null = null;
    try {
      const response = await this.#fetch(`${this.#url}/${encodeURIComponent(key)}`, {
        method: value === null ? "DELETE" : "PUT",
        headers: { ...tokenHeader(this.#token), ...(value === null ? {} : { "Content-Type": "application/json" }) },
        ...(value === null ? {} : { body: JSON.stringify({ value }) }),
        redirect: "error",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
        problem = typeof body?.error === "string" ? body.error : `The chat server answered ${response.status}. Check that it is running, then try again.`;
      }
    } catch {
      problem = UNREACHABLE;
    }
    if (problem && !this.#failing) this.onError(`A change could not be saved, so it lasts until you reload the page: ${problem}`);
    this.#failing = problem !== null;
    return problem === null;
  }
}
