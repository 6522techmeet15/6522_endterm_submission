import data from "../../contracts/networks/networks.json" with { type: "json" };

/**
 * packages/contracts/networks/networks.json, checked once when this module loads: every network the
 * app knows, with its tokens, Uniswap deployment, price feed and ENS registry. networks.ts, tokens.ts,
 * uniswap.ts, price-feeds.ts, ens.ts and delegation.ts build their exports from it; the Python span reader
 * reads the same file. A bad entry throws here, naming the network and the field, instead of failing in a
 * check later.
 */

/** A network's key in networks.json (and ethps.toml network.name): "sepolia", "anvil", ... */
export type NetworkKey = string;
/** Networks the repository's own tests, scripts and fixtures name directly. Always in networks.json. */
export type BuiltInNetworkKey = "anvil" | "sepolia";
/** A per-network table: any key may be missing, the built-in ones never are. */
export type NetworkTable<T> = Readonly<Record<NetworkKey, T>> & Readonly<Record<BuiltInNetworkKey, T>>;

export interface NetworkTokenData {
  readonly symbol: string;
  readonly name: string;
  readonly address: string;
  readonly decimals: number;
  readonly maxTransfer: string;
}

export interface NetworkData {
  readonly key: NetworkKey;
  /** Undefined for the local chain (anvil, `local`), whose chain ID is ANVIL_CHAIN_ID. */
  readonly chainId?: number;
  readonly local: boolean;
  readonly name: string;
  readonly currencySymbol: string;
  readonly blockExplorerUrl?: string;
  /** A public node the page may use on its own when ethps.toml network.rpc_url is empty. */
  readonly publicRpcUrl?: string;
  /** The page's light client (Helios): a beacon node serving light-client data, and an execution node
   * serving eth_getProof for blocks a few epochs old. The page reaches both through the chat server. */
  readonly lightClient?: { readonly consensusRpc: string; readonly executionRpc: string };
  readonly logScanFromBlock?: number;
  /** MetaMask Delegation Framework version deployed there (a version delegation.ts pins). Required. */
  readonly delegationFramework: string;
  /** Token symbols automatic payments may grant besides the native currency. */
  readonly automaticPaymentTokens: readonly string[];
  readonly tokens: readonly NetworkTokenData[];
  readonly uniswap?: {
    readonly factory: string;
    readonly router: string;
    readonly quoter: string;
    readonly weth: string;
    readonly feeTiers: readonly number[];
  };
  readonly priceFeed?: {
    readonly ethUsd: string;
    readonly decimals: number;
    readonly description: string;
    readonly label: string;
  };
  /** The ENS registry ENS names are looked up in. Absent: ENS names are not resolved on this network. */
  readonly ens?: {
    readonly registry: string;
  };
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KEY = /^[a-z][a-z0-9-]*$/;
const BUILT_IN: readonly BuiltInNetworkKey[] = ["anvil", "sepolia"];

class NetworkDataError extends Error {
  constructor(where: string, problem: string) {
    // error-message-ok: developer-only; a broken networks.json is caught at load and by the tests
    super(`packages/contracts/networks/networks.json: ${where} ${problem}`);
    this.name = "NetworkDataError";
  }
}

type Raw = Record<string, unknown>;

function isObject(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function text(o: Raw, field: string, where: string, optional = false): string | undefined {
  const v = o[field];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || v.trim() === "") throw new NetworkDataError(`${where}.${field}`, "must be a non-empty string.");
  return v;
}
function address(o: Raw, field: string, where: string): string {
  const v = text(o, field, where) as string;
  if (!ADDRESS.test(v)) throw new NetworkDataError(`${where}.${field}`, "must be a 0x address (40 hex characters).");
  return v;
}
function int(o: Raw, field: string, where: string, min: number, max: number, optional = false): number | undefined {
  const v = o[field];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new NetworkDataError(`${where}.${field}`, `must be a whole number from ${min} to ${max}.`);
  }
  return v;
}
function httpsUrl(o: Raw, field: string, where: string): string | undefined {
  const v = text(o, field, where, true);
  if (v === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new NetworkDataError(`${where}.${field}`, "must be a URL.");
  }
  if (url.protocol !== "https:") throw new NetworkDataError(`${where}.${field}`, "must be an https:// URL.");
  return v.replace(/\/+$/, "");
}

function parseToken(raw: unknown, where: string): NetworkTokenData {
  if (!isObject(raw)) throw new NetworkDataError(where, "must be an object.");
  const maxTransfer = text(raw, "maxTransfer", where) as string;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(maxTransfer) || Number(maxTransfer) <= 0) {
    throw new NetworkDataError(`${where}.maxTransfer`, 'must be a positive decimal string, like "1000".');
  }
  return Object.freeze({
    symbol: text(raw, "symbol", where) as string,
    name: text(raw, "name", where) as string,
    address: address(raw, "address", where),
    decimals: int(raw, "decimals", where, 0, 36) as number,
    maxTransfer,
  });
}

function parseNetwork(key: string, raw: unknown): NetworkData {
  const where = `networks.${key}`;
  if (!KEY.test(key)) throw new NetworkDataError(where, "has a key that is not lower-case letters, digits and dashes.");
  if (!isObject(raw)) throw new NetworkDataError(where, "must be an object.");
  const local = raw.local === true;
  const chainId = local ? undefined : int(raw, "chainId", where, 1, 4294967295);

  const rawTokens = raw.tokens ?? [];
  if (!Array.isArray(rawTokens)) throw new NetworkDataError(`${where}.tokens`, "must be a list.");
  const tokens = rawTokens.map((t, i) => parseToken(t, `${where}.tokens[${i}]`));
  const symbols = new Set<string>();
  const addresses = new Set<string>();
  for (const t of tokens) {
    if (symbols.has(t.symbol)) throw new NetworkDataError(`${where}.tokens`, `lists the symbol ${t.symbol} twice.`);
    if (addresses.has(t.address.toLowerCase())) throw new NetworkDataError(`${where}.tokens`, `lists ${t.address} twice.`);
    symbols.add(t.symbol);
    addresses.add(t.address.toLowerCase());
  }

  const rawAuto = raw.automaticPaymentTokens ?? [];
  if (!Array.isArray(rawAuto) || !rawAuto.every((s) => typeof s === "string" && symbols.has(s))) {
    throw new NetworkDataError(`${where}.automaticPaymentTokens`, "must list symbols from this network's tokens.");
  }

  let uniswap: NetworkData["uniswap"];
  if (raw.uniswap !== undefined) {
    const u = raw.uniswap;
    const w = `${where}.uniswap`;
    if (!isObject(u)) throw new NetworkDataError(w, "must be an object.");
    const feeTiers = u.feeTiers;
    if (!Array.isArray(feeTiers) || feeTiers.length === 0 || !feeTiers.every((f) => Number.isInteger(f) && f > 0 && f < 1_000_000)) {
      throw new NetworkDataError(`${w}.feeTiers`, "must be a non-empty list of fee tiers in hundredths of a basis point (3000 = 0.3%).");
    }
    uniswap = Object.freeze({
      factory: address(u, "factory", w),
      router: address(u, "router", w),
      quoter: address(u, "quoter", w),
      weth: address(u, "weth", w),
      feeTiers: Object.freeze([...(feeTiers as number[])]),
    });
  }

  let priceFeed: NetworkData["priceFeed"];
  if (raw.priceFeed !== undefined) {
    const p = raw.priceFeed;
    const w = `${where}.priceFeed`;
    if (!isObject(p)) throw new NetworkDataError(w, "must be an object.");
    priceFeed = Object.freeze({
      ethUsd: address(p, "ethUsd", w),
      decimals: int(p, "decimals", w, 0, 36) as number,
      description: text(p, "description", w) as string,
      label: text(p, "label", w) as string,
    });
  }

  let ens: NetworkData["ens"];
  if (raw.ens !== undefined) {
    const e = raw.ens;
    const w = `${where}.ens`;
    if (!isObject(e)) throw new NetworkDataError(w, "must be an object.");
    ens = Object.freeze({ registry: address(e, "registry", w) });
  }

  const blockExplorerUrl = httpsUrl(raw, "blockExplorerUrl", where);
  const publicRpcUrl = httpsUrl(raw, "publicRpcUrl", where);
  let lightClient: NetworkData["lightClient"];
  if (raw.lightClient !== undefined) {
    const l = raw.lightClient;
    const w = `${where}.lightClient`;
    if (!isObject(l)) throw new NetworkDataError(w, "must be an object with consensusRpc and executionRpc.");
    const consensusRpc = httpsUrl(l, "consensusRpc", w);
    const executionRpc = httpsUrl(l, "executionRpc", w);
    if (!consensusRpc || !executionRpc) throw new NetworkDataError(w, "needs both consensusRpc and executionRpc.");
    lightClient = Object.freeze({ consensusRpc, executionRpc });
  }
  const logScanFromBlock = int(raw, "logScanFromBlock", where, 0, Number.MAX_SAFE_INTEGER, true);
  const delegationFramework = text(raw, "delegationFramework", where) as string;
  return Object.freeze({
    key,
    ...(chainId !== undefined ? { chainId } : {}),
    local,
    name: text(raw, "name", where) as string,
    currencySymbol: text(raw, "currencySymbol", where) as string,
    ...(blockExplorerUrl !== undefined ? { blockExplorerUrl } : {}),
    ...(publicRpcUrl !== undefined ? { publicRpcUrl } : {}),
    ...(lightClient ? { lightClient } : {}),
    ...(logScanFromBlock !== undefined ? { logScanFromBlock } : {}),
    delegationFramework,
    automaticPaymentTokens: Object.freeze([...(rawAuto as string[])]),
    tokens: Object.freeze(tokens),
    ...(uniswap ? { uniswap } : {}),
    ...(priceFeed ? { priceFeed } : {}),
    ...(ens ? { ens } : {}),
  });
}

function load(raw: unknown): NetworkTable<NetworkData> {
  if (!isObject(raw) || !isObject(raw.networks)) throw new NetworkDataError("networks", "must be an object of networks.");
  const out: Record<string, NetworkData> = {};
  for (const [key, value] of Object.entries(raw.networks)) out[key] = parseNetwork(key, value);
  for (const key of BUILT_IN) if (!out[key]) throw new NetworkDataError(`networks.${key}`, "is missing; the tests and scripts need it.");
  // The local chain is Anvil, started by `pnpm anvil` / `ethps start` on ports.anvil: only "anvil" may be local.
  for (const n of Object.values(out)) {
    if (n.local !== (n.key === "anvil")) throw new NetworkDataError(`networks.${n.key}.local`, n.local ? "may only be set on anvil." : "must be true on anvil.");
  }
  return Object.freeze(out) as NetworkTable<NetworkData>;
}

export const NETWORK_DATA: NetworkTable<NetworkData> = load(data);

/** Builds a per-network table from NETWORK_DATA; `pick` returns undefined where a network lacks the part. */
export function perNetwork<T>(pick: (n: NetworkData) => T): NetworkTable<T> {
  return Object.freeze(Object.fromEntries(Object.values(NETWORK_DATA).map((n) => [n.key, pick(n)]))) as NetworkTable<T>;
}
