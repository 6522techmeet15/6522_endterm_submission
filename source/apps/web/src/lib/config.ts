import type { PageSettings } from "#packages/shared/config/settings.mjs";
import records from "#packages/contracts/records/records.json" with { type: "json" };
import { networkFromSettings, offeredNetworks, type NetworkConfig, type NetworkKey } from "#packages/shared/config/networks.js";
import type { AddressBookEntry, SpendingPolicy } from "#packages/core/permissions/index.js";
import type { TokenListEntry } from "#packages/shared/config/token-list.js";
import { AUTOMATIC_PAYMENT_TOKENS, TOKEN_LISTS } from "#packages/shared/config/tokens.js";
import { UNISWAP, type UniswapConfig } from "#packages/shared/config/uniswap.js";
import { cowFor, type CowConfig } from "#packages/shared/config/cow.js";
import { parseEther, parseUnits } from "ethers";

/**
 * ethps.toml's "page" settings (none secret), checked by vite.config.ts at start and built in as
 * __ETHPS_SETTINGS__. A Node script that imports page code sets globalThis.__ETHPS_SETTINGS__ first.
 */
declare const __ETHPS_SETTINGS__: PageSettings | undefined;

function load(): PageSettings {
  if (typeof __ETHPS_SETTINGS__ !== "undefined") return __ETHPS_SETTINGS__;
  const fromScript = (globalThis as { __ETHPS_SETTINGS__?: PageSettings }).__ETHPS_SETTINGS__;
  if (fromScript) return fromScript;
  throw new Error("The page was started without its settings. Start it with pnpm dev:web, then reload.");
}

export const PAGE: PageSettings = load();

/** http://127.0.0.1:<ports.chat_server>, where the chat server always listens. */
export const CHAT_SERVER_ORIGIN = `http://127.0.0.1:${PAGE["ports.chat_server"]}`;

/** document_reader.url, else http://127.0.0.1:<ports.document_reader>. */
export const DOCUMENT_READER_URL = PAGE["document_reader.url"] || `http://127.0.0.1:${PAGE["ports.document_reader"]}`;

/** Rules for contacts and activity records; the chat server checks the same file (packages/contracts/records). */
export interface Records {
  readonly contact: {
    /** What a contact name may look like: ASCII letters, digits, space and . ' _ -, starting with a letter. */
    readonly namePattern: string;
    /** Words the page and the intent layer read as amounts or as the user, never as a contact. */
    readonly reservedNames: readonly string[];
  };
  readonly activity: {
    /** Every transaction kind a row may have: exactly the controller's (checked in activity.ts). */
    readonly kinds: readonly string[];
    /** Every proposal state a row may have: exactly the controller's (checked in activity.ts). */
    readonly states: readonly string[];
    /** The most characters each text field may hold. */
    readonly maxText: Readonly<Record<"title" | "amount" | "asset" | "recipient_name" | "reason" | "created_at", number>>;
  };
}

export const RECORDS: Records = records;

/** Where this browser keeps the network the user picked in the page (a network key, nothing else). */
export const NETWORK_KEY = "ethps.network.v1";

/** The networks the user may pick here: every one in networks.json, the local chain only when ethps.toml selects it. */
export const OFFERED_NETWORKS: readonly NetworkConfig[] = offeredNetworks(PAGE);

/**
 * The network this page load runs on: the user's pick when it is still offered, else ethps.toml network.name.
 * Storage is not trusted: anything that is not an offered network's key reads as "not picked".
 */
export function selectedNetworkKey(storage: Pick<Storage, "getItem"> | null, page: PageSettings): NetworkKey {
  let picked: string | null = null;
  try {
    picked = storage?.getItem(NETWORK_KEY) ?? null;
  } catch {
    picked = null;
  }
  return offeredNetworks(page).find((n) => n.key === picked)?.key ?? page["network.name"];
}

/** Saves the pick for the next page load. False when the browser blocks storage (the page then stays as it is). */
export function saveNetworkKey(storage: Pick<Storage, "setItem"> | null, key: NetworkKey): boolean {
  if (!storage || !OFFERED_NETWORKS.some((n) => n.key === key)) return false;
  try {
    storage.setItem(NETWORK_KEY, key);
    return true;
  } catch {
    return false;
  }
}

/** Drops the pick: the next page load runs on ethps.toml network.name (after Settings > System changed it). */
export function forgetNetworkKey(storage: Pick<Storage, "removeItem"> | null): void {
  try {
    storage?.removeItem(NETWORK_KEY);
  } catch {
    // Blocked storage held no pick either.
  }
}

/** This browser's own storage, or null (a Node script, or storage blocked). */
export function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * TRUSTED configuration from ethps.toml and the user's pick in the page, never from model output. Read once:
 * picking another network reloads the page, so everything built per network starts fresh.
 */
const SELECTED = networkFromSettings(PAGE, selectedNetworkKey(browserStorage(), PAGE));
/** Local chains only: MetaMask's permissions (automatic payments) don't list 31337, so Anvil can run under another ID. */
const LOCAL_CHAIN_ID = SELECTED.isLocal && PAGE["network.local_chain_id"] > 0 ? PAGE["network.local_chain_id"] : SELECTED.chainId;
export const NETWORK = LOCAL_CHAIN_ID === SELECTED.chainId ? SELECTED : { ...SELECTED, chainId: LOCAL_CHAIN_ID, name: `${SELECTED.name} as chain ${LOCAL_CHAIN_ID}` };

export const POLICY: SpendingPolicy = {
  allowedChainIds: [NETWORK.chainId],
  // The default limit; the user can change it in Settings, up to AGENT_LIMIT_CEILING_WEI.
  maxNativeTransferWei: parseEther(PAGE["wallet.default_limit_eth"]),
  requireApproval: true, // not a setting: every transfer and swap needs the user's approval
  swapSlippageBps: PAGE["wallet.swap_slippage_bps"], // 50 = 0.5%: the least a swap may pay out, below the on-chain quote
  swapMaxPriceDeviationBps: PAGE["wallet.swap_max_price_deviation_bps"], // 200 = 2%: refuse a pool this far from its average
  swapPriceWindowSeconds: PAGE["wallet.swap_price_window_s"], // the average's window (1800 = 30 minutes)
};

/** wallet.rejection_limit: proposals that may fail safety checks in the window before new ones pause. */
export const REJECTION_LIMIT = {
  max: PAGE["wallet.rejection_limit.max_failures"],
  windowMs: PAGE["wallet.rejection_limit.window_min"] * 60_000,
} as const;

/** agent.max_tool_rounds / agent.max_tool_calls_per_round: the chat turn's tool limits (chat-loop.ts). */
export const TOOL_LIMITS = {
  maxToolRounds: PAGE["agent.max_tool_rounds"],
  maxToolCallsPerRound: PAGE["agent.max_tool_calls_per_round"],
} as const;

/** chats.max_blocked_messages: a chat with this many blocked messages ends; the user starts a new one. */
export const MAX_BLOCKED_MESSAGES = PAGE["chats.max_blocked_messages"];


/** wallet.priority_fee_gwei: the tip expected on top of the base fee when estimating the network fee. */
export const PRIORITY_FEE_WEI = parseUnits(PAGE["wallet.priority_fee_gwei"], "gwei");

/**
 * Shared secret for the local chat server (same value as its CHAT_TOKEN). It is built into the page,
 * so it only keeps out other programs that do not know it, not one that can read this page or `.env`.
 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
export const CHAT_TOKEN = env.VITE_CHAT_TOKEN || ""; // a secret: from .env, never ethps.toml

/** Public by design (sent to WalletConnect's relay), so a setting, not a secret. Empty turns "Phone wallet" off. */
export const WALLETCONNECT_PROJECT_ID = PAGE["wallet.walletconnect_project_id"];

/** The highest limit Settings accepts; a stored value above it (edited storage) is ignored. */
export const AGENT_LIMIT_CEILING_WEI = parseEther(PAGE["wallet.limit_ceiling_eth"]);

/** A chat server address with this page's network: the server reads `network` on each request that depends on it. */
export function withNetwork(url: string | URL): string {
  const out = new URL(url);
  out.searchParams.set("network", NETWORK.key);
  return out.toString();
}

/** A chain's name for the cards and notices: an offered network's, else "chain <id>". */
export function chainName(chainId: number): string {
  if (chainId === NETWORK.chainId) return NETWORK.name;
  return OFFERED_NETWORKS.find((n) => n.chainId === chainId)?.name ?? `chain ${chainId}`;
}

/** Undefined: swaps are unavailable. */
export const UNISWAP_CONFIG: UniswapConfig | undefined = UNISWAP[NETWORK.key];

/**
 * Undefined: limit orders are unavailable. Not offered when a local chain runs under another chain
 * ID: `pnpm deploy:cow` deploys on 31337 only, and an order's signature names the chain.
 */
export const COW_CONFIG: CowConfig | undefined = NETWORK.chainId === SELECTED.chainId ? cowFor(NETWORK.key, PAGE["ports.cow_stub"]) : undefined;

/** Local chain only: public Anvil dev accounts. Never on Sepolia, where their keys are public and bots control them. */
export const LOCAL_SEED_CONTACTS: readonly AddressBookEntry[] = NETWORK.isLocal
  ? [
      { name: "Rahul", address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" },
      { name: "Priya", address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" },
    ]
  : [];

/** Trusted ERC-20 list. On Anvil, `pnpm deploy:test-token` creates TUSD. */
export const TOKENS: readonly TokenListEntry[] = TOKEN_LISTS[NETWORK.key] ?? [];

/** ERC-20 tokens automatic payments may grant here, besides ETH (networks.json automaticPaymentTokens). */
export const AUTOMATIC_TOKENS: readonly TokenListEntry[] = (AUTOMATIC_PAYMENT_TOKENS[NETWORK.key] ?? []).flatMap((symbol) =>
  TOKENS.filter((t) => t.symbol === symbol),
);
