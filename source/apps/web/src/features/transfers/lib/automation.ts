/**
 * Automatic (pre-authorised) payments, shared by the chat page and the permissions lab.
 *
 * Permissions granted in MetaMask are kept in the local chat server's general.db (public data: terms, the
 * signed delegation, its hash; never a key). Storage is not trusted: the executor rebuilds every
 * permission from its signed delegation before using it. The session key is held by the local chat
 * server and signs on request (server-session-key.ts, #386), so it never enters the browser; set
 * wallet.server_session_keys = false to keep it in the browser instead (session-key.ts).
 *
 * The on/off switch is set only by the user, on this page's own controls. Nothing here is
 * reachable from the model's tools.
 */
import type { Grant, GrantRequest } from "#packages/core/permissions/index.js";
import { ConversationGuard, DEFAULT_AUTOMATION_POLICY, type AutomationPolicy } from "#packages/core/validation/index.js";
import { DelegationAutomaticExecutor } from "#packages/adapters/wallets/session/automatic-executor.js";
import { DelegationRedeemer } from "#packages/adapters/wallets/session/delegation-redeemer.js";
import { BrowserSessionKeyStore } from "#packages/adapters/wallets/session/session-key.js";
import { ServerSessionKeyStore } from "#packages/adapters/wallets/session/server-session-key.js";
import { delegationFrameworkFor } from "#packages/shared/config/delegation.js";
import { appRpcUrl } from "#packages/shared/config/networks.js";
import { AccessLayerError } from "#packages/shared/errors/errors.js";
import { CHAT_SERVER_ORIGIN, CHAT_TOKEN, NETWORK, PAGE, withNetwork } from "../../../lib/config.js";
import type { KeyValueStorage } from "../../../lib/utils.js";

export const GRANTS_KEY = "ethps.preauth.grants.v1";
export const AUTOMATION_KEY = "ethps.automation.enabled.v1";

/**
 * The app's own RPC for permission reads and the session key's transactions: the chat server's network
 * relay (POST /rpc), never a node directly. A page cannot choose a proxy, so the chat server sends these
 * on through LLM_PROXY_URL (Tor) when it is set, and the node does not see the user's address. The node
 * is the chat server's node for this page's network (the `network` in the address): network.rpc_url for ethps.toml's
 * network, else the network's default (packages/agent/server_common/rpc_relay.py).
 */
export const APP_RPC_URL = withNetwork(`${CHAT_SERVER_ORIGIN}/rpc`);
/** True when the chat server's node is a public third-party node chosen by default (the page says so). */
/** Where the session key lives: in the chat server on this computer (the default, #386), or in this browser. */
export const KEYS_ON_SERVER = PAGE["wallet.server_session_keys"];

export const APP_RPC_IS_DEFAULT_PUBLIC =!NETWORK.rpcUrl && appRpcUrl(NETWORK, PAGE["network.use_public_rpc"]) !== "";

const TOKEN_HEADER = "X-Chat-Token";
export const RELAY_DOWN_MESSAGE =
  "The chat server could not be reached, so nothing was sent to the network. Start the chat server (pnpm chat:server), then try again.";
export const RELAY_FAILED_MESSAGE =
  "The chat server could not pass this request on to the network. Try again; if it keeps failing, restart the chat server and read the message it prints.";
export const RELAY_PRIVATE_MESSAGE =
  "The private connection that hides your internet address is not working, so nothing was sent to the network. Try again in a moment, or use the note under the chat box to connect without hiding your address.";
/** A payment never goes without the private connection, not even with the note's OK (the chat server refuses it). */
export const RELAY_PRIVATE_SEND_MESSAGE =
  "The private connection that hides your internet address is not working, so your payment was not sent. Payments never go without it: sent from your own address, they could be tied to you on the public chain. Try again once it works.";

/**
 * The user's OK, from the note under the chat box, for the page's network reads to go without the private
 * connection while it is down (#260). It never covers a payment: the chat server refuses a broadcast without it. Kept in memory only: a reload starts private again, and the note turns it
 * off as soon as the private connection works. Never set by anything but that button.
 */
export const directRelay = {
  allowed: false,
  /** Told when the relay answers that the private connection is down, so the note can show at once. */
  onDown: new Set<() => void>(),
};
const ALLOW_DIRECT_HEADER = "X-Allow-Direct";

/**
 * A fetch for the network relay: adds the chat token, and turns a refusal into an AccessLayerError
 * (NETWORK_RELAY) carrying the chat server's own message ("start Tor…"), so the user sees what to do
 * instead of an unexpected-error message. Libraries keep it as the cause (toErrorInfo finds it). An
 * abort (a timeout) is passed on unchanged.
 */
export function relayFetch(token: string = CHAT_TOKEN, fetchImpl: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(TOKEN_HEADER, token);
    if (directRelay.allowed) headers.set(ALLOW_DIRECT_HEADER, "1");
    let response: Response;
    try {
      response = await fetchImpl(input, { ...init, headers });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw new AccessLayerError("NETWORK_RELAY", RELAY_DOWN_MESSAGE);
    }
    if (response.ok) return response;
    let message = "";
    try {
      const body = (await response.json()) as { error?: unknown; code?: unknown; send?: unknown } | null;
      if (body?.code === "PRIVATE_CONNECTION") {
        directRelay.onDown.forEach((tell) => tell());
        message = body.send === true ? RELAY_PRIVATE_SEND_MESSAGE : RELAY_PRIVATE_MESSAGE;
      } else if (typeof body?.error === "string") message = body.error.trim().slice(0, 300);
    } catch {
      // not the chat server's JSON: the general message below
    }
    throw new AccessLayerError("NETWORK_RELAY", message || RELAY_FAILED_MESSAGE);
  };
}

export interface StoredGrant {
  readonly grant: Grant;
  readonly request: GrantRequest;
  readonly createdAt: number;
  readonly notes: readonly string[];
}

/** bigint-safe JSON for saved values and downloads. */
export const toJson = (v: unknown, space?: number): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? { $big: x.toString() } : x), space);
export const fromJson = <T>(s: string): T => JSON.parse(s, (_k, x) => (x && typeof x === "object" && typeof x.$big === "string" ? BigInt(x.$big) : x)) as T;

export function loadStoredGrants(storage: KeyValueStorage | null, chainId: number): StoredGrant[] {
  try {
    const raw = storage?.getItem(GRANTS_KEY);
    return raw ? fromJson<StoredGrant[]>(raw).filter((g) => g?.grant?.chainId === chainId) : [];
  } catch {
    return [];
  }
}

/** Saves this chain's permissions, keeping other chains' entries. Returns false if storage failed. */
export function saveStoredGrants(storage: KeyValueStorage | null, chainId: number, grants: readonly StoredGrant[]): boolean {
  try {
    const raw = storage?.getItem(GRANTS_KEY);
    const others = raw ? fromJson<StoredGrant[]>(raw).filter((g) => g?.grant?.chainId !== chainId) : [];
    storage?.setItem(GRANTS_KEY, toJson([...grants, ...others]));
    return storage !== null;
  } catch {
    return false;
  }
}

export function automationEnabled(storage: KeyValueStorage | null): boolean {
  try {
    return storage?.getItem(AUTOMATION_KEY) === "on";
  } catch {
    return false;
  }
}

export function setAutomationEnabled(storage: KeyValueStorage | null, on: boolean): void {
  try {
    storage?.setItem(AUTOMATION_KEY, on ? "on" : "off");
  } catch {
    /* the switch then lasts until reload only */
  }
}

/**
 * Everything the access controller needs for automatic mode on this page. Returns undefined when
 * the network has no node for the app to use (no network.rpc_url, and no public node or
 * network.use_public_rpc = false) or no delegation framework in networks.json: then every transfer
 * needs a click, as before.
 */
export function createAutomation(storage: KeyValueStorage | null, isOn: () => boolean) {
  const framework = delegationFrameworkFor(NETWORK.key);
  if (!APP_RPC_URL || !appRpcUrl(NETWORK, PAGE["network.use_public_rpc"]) || !framework) return undefined;
  const guard = new ConversationGuard();
  const redeemer = new DelegationRedeemer({ rpcUrl: APP_RPC_URL, chainId: NETWORK.chainId, framework, fetchFn: relayFetch() });
  // The key lives in the chat server (never the browser) unless turned off (#386). It signs on request;
  // the page builds the transaction and the delegation ticket and broadcasts, exactly as before.
  const keys = KEYS_ON_SERVER
    ? new ServerSessionKeyStore({ baseUrl: CHAT_SERVER_ORIGIN, token: CHAT_TOKEN })
    : new BrowserSessionKeyStore();
  const executor = new DelegationAutomaticExecutor({ redeemer, keys, saved: () => loadStoredGrants(storage, NETWORK.chainId), framework });
  const policy = (): AutomationPolicy => ({ ...DEFAULT_AUTOMATION_POLICY, enabled: isOn() });
  return { executor, guard, policy, redeemer, keys, framework };
}

/** Fields that carry outside text: an unlisted token's own symbol or name, read from its contract. */
const OUTSIDE_TEXT_FIELDS = new Set(["untrustedSymbol", "untrustedName"]);

/**
 * Whether a tool result carries outside text. Only an unlisted token's own symbol or name counts, and
 * only when it has a value. The model's own note (`untrustedAgentNote`) is not outside content: the
 * model already wrote it.
 */
export function hasUntrustedText(result: unknown, depth = 0): boolean {
  if (depth > 20 || result === null || typeof result !== "object") return false;
  if (Array.isArray(result)) return result.some((x) => hasUntrustedText(x, depth + 1));
  for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
    if (OUTSIDE_TEXT_FIELDS.has(key) && typeof value === "string" && value.trim() !== "") return true;
    if (hasUntrustedText(value, depth + 1)) return true;
  }
  return false;
}
