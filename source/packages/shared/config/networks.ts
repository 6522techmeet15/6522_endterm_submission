import { ANVIL_CHAIN_ID, anvilRpcUrl } from "./local-chain.mjs";
import type { PageSettings } from "./settings.mjs";
import { NETWORK_DATA, perNetwork, type NetworkKey, type NetworkTable } from "./network-data.js";

/**
 * Trusted network configuration. The application (never the model) selects the active network.
 * A proposal's chainId is only compared against this configuration; it cannot change it.
 */
export interface NetworkConfig {
  readonly key: NetworkKey;
  readonly chainId: number;
  readonly name: string;
  /**
   * RPC URL offered to the wallet when adding the network. Empty in NETWORKS: wallets know public networks', and
   * the local chain's comes from ethps.toml ports.anvil (networkFromSettings).
   */
  readonly rpcUrl: string;
  readonly isLocal: boolean;
  readonly currencySymbol: string;
  readonly blockExplorerUrl?: string;
  /**
   * First block to scan for event logs (e.g. token approvals). Unset means "only the most recent
   * DEFAULT_LOG_SCAN_BLOCKS blocks", because public RPCs reject large log ranges.
   */
  readonly logScanFromBlock?: number;
}

export const DEFAULT_LOG_SCAN_BLOCKS = 10_000;

export type { NetworkKey } from "./network-data.js";

/** Every network in packages/contracts/networks/networks.json, by key. */
export const NETWORKS: NetworkTable<NetworkConfig> = perNetwork((n) =>
  Object.freeze({
    key: n.key,
    chainId: n.local ? ANVIL_CHAIN_ID : (n.chainId as number),
    name: n.name,
    rpcUrl: "",
    isLocal: n.local,
    currencySymbol: n.currencySymbol,
    ...(n.blockExplorerUrl !== undefined ? { blockExplorerUrl: n.blockExplorerUrl } : {}),
    ...(n.logScanFromBlock !== undefined ? { logScanFromBlock: n.logScanFromBlock } : {}),
  }),
);

/** The network ethps.toml names when it names none (keep in step with network.name there). */
export const DEFAULT_NETWORK: NetworkKey = "sepolia";

/**
 * The public node the page uses on its own (automatic payments) when no rpc_url is set, from
 * networks.json publicRpcUrl. A third party sees its traffic; ethps.toml network.use_public_rpc = false
 * turns it off.
 */
export const DEFAULT_PUBLIC_RPC: Readonly<Partial<Record<NetworkKey, string>>> = Object.freeze(
  Object.fromEntries(Object.values(NETWORK_DATA).flatMap((n) => (n.publicRpcUrl ? [[n.key, n.publicRpcUrl]] : []))),
);

/**
 * The RPC the page itself reads from and sends through: the configured one, else the network's public
 * node when `usePublicRpc` allows it (may be empty).
 */
export function appRpcUrl(network: Pick<NetworkConfig, "key" | "rpcUrl">, usePublicRpc = true): string {
  return network.rpcUrl || (usePublicRpc ? DEFAULT_PUBLIC_RPC[network.key] : undefined) || "";
}

/**
 * The networks with a light client (networks.json lightClient): Helios in the page checks payment reads
 * against them. The page never contacts these nodes itself: the chat server passes Helios's requests on
 * (/light/<network>/execution, /light/<network>/consensus) on the same route as /rpc, never directly.
 */
export const LIGHT_CLIENT: Readonly<Record<string, { readonly consensusRpc: string; readonly executionRpc: string }>> = Object.freeze(
  Object.fromEntries(Object.values(NETWORK_DATA).flatMap((n) => (n.lightClient ? [[n.key, n.lightClient]] : []))),
);

/** Resolve a network by key. Unknown keys throw instead of silently falling back. */
export function selectNetwork(key: string | undefined, overrides: { rpcUrl?: string } = {}): NetworkConfig {
  const resolved = (key ?? DEFAULT_NETWORK).trim().toLowerCase();
  const base = NETWORKS[resolved];
  if (!base) {
    const known = Object.keys(NETWORKS).join(", ");
    throw new Error(`Unsupported network "${resolved}". Set network.name in ethps.toml to one of: ${known} (packages/contracts/networks/networks.json), then restart.`);
  }
  return overrides.rpcUrl ? { ...base, rpcUrl: overrides.rpcUrl } : base;
}

/**
 * The networks a page may run on: every network in networks.json except the local chain, which only
 * when ethps.toml network.name selects it (Anvil runs only then). ethps.toml's network comes first.
 */
export function offeredNetworks(s: Pick<PageSettings, "network.name" | "network.rpc_url" | "ports.anvil">): NetworkConfig[] {
  const keys = Object.values(NETWORKS).filter((n) => !n.isLocal || n.key === s["network.name"]).map((n) => n.key);
  return [s["network.name"], ...keys.filter((k) => k !== s["network.name"])].map((k) => networkFromSettings(s, k));
}

/**
 * Network `key` (ethps.toml network.name when not given) with its node: network.rpc_url is the node of
 * network.name only, so another network gets none; the local chain's is its address on ports.anvil.
 */
export function networkFromSettings(s: Pick<PageSettings, "network.name" | "network.rpc_url" | "ports.anvil">, key: NetworkKey = s["network.name"]): NetworkConfig {
  const base = selectNetwork(key);
  const configured = base.key === s["network.name"] ? s["network.rpc_url"] : "";
  return selectNetwork(key, { rpcUrl: configured || (base.isLocal ? anvilRpcUrl(s["ports.anvil"]) : "") });
}
