import { AccessLayerError } from "../../shared/errors/errors.js";

/**
 * Etherscan lookups for get_onchain_history and get_address_profile, made by the chat server
 * (packages/agent/server_common/explorer.py, POST /explorer): it holds ETHERSCAN_API_KEY and sends them on
 * the LLM_PROXY_URL route. The page sends one of two fixed queries with an address already resolved.
 * Everything returned is public chain data; token symbols and names off the trusted list are marked untrusted.
 */
export interface HistoryQuery {
  readonly address: string;
  readonly asset?: string;
  readonly direction?: "any" | "in" | "out";
  readonly counterparty?: string;
  readonly fromDate?: string;
  readonly toDate?: string;
  readonly limit?: number;
  readonly order?: "newest" | "oldest" | "largest" | "highestFee";
  readonly includeUntrusted?: boolean;
}

export interface ExplorerSource {
  history(query: HistoryQuery): Promise<Record<string, unknown>>;
  profile(address: string): Promise<Record<string, unknown>>;
}

/** Lookups wait on Etherscan, through Tor when it is set: up to 7 calls, one after another. */
export const DEFAULT_EXPLORER_TIMEOUT_MS = 90_000;

/** The chat server's codes, as the model is told them. The server's own text is never passed on. */
const MESSAGES: Record<string, string> = {
  NOT_SET_UP:
    "On-chain history and address lookups are not set up: they need a free Etherscan API key. Tell the user to add ETHERSCAN_API_KEY to .env and restart ETHPS. Until then only this app session's activity is known (get_recent_activity).",
  LOCAL_NETWORK: "This is the local test network, which no block explorer indexes, so there is no on-chain history to read. Only this app session's activity is known (get_recent_activity).",
  KEY_REJECTED: "Etherscan refused the API key. Tell the user to check ETHERSCAN_API_KEY in .env, then restart ETHPS.",
  RATE_LIMITED: "Etherscan's rate limit was reached. Try again in a few seconds, or ask for a shorter period.",
  CHAIN_NOT_COVERED: "Etherscan's plan for this API key does not cover this network, so its history cannot be read.",
  UNREACHABLE: "Etherscan could not be reached (check the internet connection, or Tor when it is set). Try again in a moment.",
  PRIVATE_CONNECTION:
    "The private connection (Tor or the proxy in LLM_PROXY_URL) could not be reached, so nothing was sent to Etherscan: a lookup carries the user's wallet address and is never sent without it. Tell the user to start Tor (or check LLM_PROXY_URL) and ask again.",
  TOO_MUCH: "Etherscan's answer was too large. Ask for a shorter period or one asset.",
  TOO_SLOW: "Etherscan took too long on this address (it has a very long history). Try again, or ask for a shorter period or one asset.",
  BAD_REPLY: "Etherscan sent an answer ETHPS cannot use. Try again in a moment.",
  UNAVAILABLE: "The chat server did not answer, so the on-chain lookup was not made. Try again in a moment.",
};

const ARGUMENT_MESSAGES: Record<string, string> = {
  UNKNOWN_TOKEN: "asset is not a token on the app's trusted list. Give \"ETH\", \"NFT\", a listed symbol (see get_balances) or the token's 0x contract address.",
  LARGEST_NEEDS_ASSET: "order \"largest\" compares amounts of one asset only: give asset as well.",
};

/** Codes that mean Etherscan cannot serve this network at all (not a passing failure): get_onchain_history then reads the wallet's own node (#280). */
export const NO_EXPLORER_CODES: ReadonlySet<string> = new Set(["NOT_SET_UP", "LOCAL_NETWORK", "CHAIN_NOT_COVERED"]);

function unavailable(code: string): AccessLayerError {
  return new AccessLayerError("EXPLORER_UNAVAILABLE", MESSAGES[code] ?? (MESSAGES.UNAVAILABLE as string), [code]);
}

/** HTTP client for the chat server's /explorer. */
export class HttpExplorerClient implements ExplorerSource {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  /** `url`: the chat server's /explorer, with the page's network (`?network=<key>`). */
  constructor(url: string, token: string, fetchImpl?: typeof fetch, timeoutMs: number = DEFAULT_EXPLORER_TIMEOUT_MS) {
    this.#url = url;
    this.#token = token;
    // Browsers throw "Illegal invocation" when fetch is called with `this` other than window.
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = timeoutMs;
  }

  history(query: HistoryQuery): Promise<Record<string, unknown>> {
    return this.#post({ query: "history", ...query });
  }

  profile(address: string): Promise<Record<string, unknown>> {
    return this.#post({ query: "profile", address });
  }

  async #post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    let reply: unknown;
    try {
      response = await this.#fetch(this.#url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Chat-Token": this.#token },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
      reply = await response.json().catch(() => undefined);
    } catch {
      throw unavailable("UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
    const r = (typeof reply === "object" && reply !== null ? reply : {}) as { result?: unknown; code?: unknown; field?: unknown };
    if (response.ok && typeof r.result === "object" && r.result !== null && !Array.isArray(r.result)) return r.result as Record<string, unknown>;
    const code = typeof r.code === "string" ? r.code : "UNAVAILABLE";
    if (response.status === 400) {
      const field = typeof r.field === "string" && /^[\w()]{1,32}$/.test(r.field) ? r.field : "(arguments)";
      // error-message-ok: model-facing tool argument error
      throw new AccessLayerError("INVALID_ARGUMENTS", ARGUMENT_MESSAGES[code] ?? `The lookup's ${field} is not valid.`);
    }
    throw unavailable(code);
  }
}
