import type { NetworkKey } from "./networks.js";
import { ANVIL_UNISWAP, SEPOLIA_UNISWAP } from "./uniswap.js";

/**
 * TRUSTED CoW Protocol settings per network, owned by the app (never by model output). Limit orders
 * are offered only where an entry exists.
 */
export interface CowConfig {
  /** GPv2Settlement: the EIP-712 verifying contract, `filledAmount`, `invalidateOrder`. */
  readonly settlement: string;
  /** GPv2VaultRelayer: the only spender an order's approval may name. */
  readonly vaultRelayer: string;
  /** Order book API root, without a trailing slash (for example https://api.cow.fi/sepolia). */
  readonly apiBaseUrl: string;
  /** WETH9: what "ETH" means in an order. Selling ETH wraps it first; buying ETH buys WETH. */
  readonly weth: string;
  /** The app's label for WETH on this network. */
  readonly wethLabel: string;
}

/** `appData` every order carries: the empty JSON object, whose hash CoW documents. */
export const COW_APP_DATA = "{}";
/** keccak256("{}"), as CoW's API documentation states; checked in cow-order.test.ts. */
export const COW_APP_DATA_HASH = "0xb48d38f93eaa084033fc5970bf96e559c33c4cdc07d889ab00b4d63f9590739d";

/** Expiry choices offered to the user, in seconds. The longest is 30 days. */
export const COW_EXPIRY_SECONDS = Object.freeze({ hour: 3600, day: 86_400, week: 7 * 86_400, month: 30 * 86_400 });
export type CowExpiry = keyof typeof COW_EXPIRY_SECONDS;

/**
 * Local CoW deployment made by `pnpm deploy:cow` (`scripts/chain/deploy-cow.ts`) from Anvil dev account #3
 * at nonces 0-1 on a fresh chain (after `pnpm deploy:uniswap`, whose WETH it uses): the
 * GPv2AllowListAuthentication implementation, then GPv2Settlement, which creates its VaultRelayer.
 * The same account is the allow-list manager and the only solver, so tests and the local order-book
 * stub (`pnpm cow:stub`) can fill orders. Public dev addresses only; no keys.
 */
export const ANVIL_COW = Object.freeze({
  deployer: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  authenticator: "0x057ef64E23666F000b34aE31332854aCBd1c8544",
  settlement: "0x261D8c5e9742e6f7f1076Fa1F560894524e19cad",
  vaultRelayer: "0xF3dfB0A70010735B0A14B4A69aFC242b19600049",
  /** Settlement's constructor needs a Balancer Vault address; orders with erc20 balances never use it. */
  vault: "0xBA12222222228d8Ba445958a75a0704d566BF2C8",
  /** Where `pnpm cow:stub` listens by default (ethps.toml `ports.cow_stub`; see cowFor). */
  apiBaseUrl: "http://127.0.0.1:8091",
});

/**
 * CoW's official Sepolia deployment (`@cowprotocol/contracts@1.8.0`, deployments/sepolia), checked
 * on-chain on 2026-11-21: the settlement's `vaultRelayer()` is the relayer below, and its code is the
 * package's GPv2Settlement with only the four constructor-set values filled in. The order book API
 * at `apiBaseUrl` answered `/api/v1/version` and allows browser requests from any origin.
 */
export const SEPOLIA_COW = Object.freeze({
  settlement: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41",
  vaultRelayer: "0xC92E8bdf79f0507f65a392b0ab4667716BFE0110",
  apiBaseUrl: "https://api.cow.fi/sepolia",
});

export const COW: Readonly<Record<NetworkKey, CowConfig | undefined>> = Object.freeze({
  anvil: Object.freeze({
    settlement: ANVIL_COW.settlement,
    vaultRelayer: ANVIL_COW.vaultRelayer,
    apiBaseUrl: ANVIL_COW.apiBaseUrl,
    weth: ANVIL_UNISWAP.weth,
    wethLabel: "WETH",
  }),
  sepolia: Object.freeze({
    settlement: SEPOLIA_COW.settlement,
    vaultRelayer: SEPOLIA_COW.vaultRelayer,
    apiBaseUrl: SEPOLIA_COW.apiBaseUrl,
    weth: SEPOLIA_UNISWAP.weth,
    wethLabel: "WETH",
  }),
});

/**
 * The CoW settings for a network, or undefined where limit orders are not offered. On Anvil the
 * order book is the local stub, on the `ports.cow_stub` port from ethps.toml.
 */
export function cowFor(network: NetworkKey, cowStubPort: number): CowConfig | undefined {
  const cow = COW[network];
  if (!cow || network !== "anvil") return cow;
  return Object.freeze({ ...cow, apiBaseUrl: `http://127.0.0.1:${cowStubPort}` });
}
