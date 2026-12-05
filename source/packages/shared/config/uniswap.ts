import type { TokenListEntry } from './token-list.js';
import { NETWORK_DATA, perNetwork, type NetworkTable } from './network-data.js';

/**
 * TRUSTED Uniswap v3 contracts per network, owned by the app (never by model output). The router
 * and quoter named here are the only contracts a swap may call or quote from.
 */
export interface UniswapConfig {
  /** UniswapV3Factory: looks up the pool a swap uses, for the fair-price check. */
  readonly factory: string;
  /** SwapRouter02: executes the swap. */
  readonly router: string;
  /** QuoterV2: read-only price quotes, simulated against the live pool. */
  readonly quoter: string;
  /** WETH9 used by the router. Swaps from ETH are routed through it; the user never holds WETH. */
  readonly weth: string;
  /** Pool fee tiers to quote, in hundredths of a basis point (3000 = 0.3%). The best quote wins. */
  readonly feeTiers: readonly number[];
}

/**
 * Local Uniswap deployment made by `pnpm deploy:uniswap` (`scripts/chain/deploy-uniswap.ts`) from Anvil
 * dev account #8 at nonces 0-5 on a fresh chain, so the addresses never change. The same account
 * creates a WETH/TDAI pool (0.3%) at 1 ETH = 3000 TDAI and adds 100 WETH + 300,000 TDAI of
 * liquidity. Public dev addresses only; no keys.
 */
const ANVIL_DATA = NETWORK_DATA.anvil;
const ANVIL_TDAI = ANVIL_DATA.tokens.find((t) => t.symbol === 'TDAI');
// error-message-ok: developer-only; networks.json must keep the local chain's Uniswap deployment
if (!ANVIL_DATA.uniswap || !ANVIL_TDAI) throw new Error('packages/contracts/networks/networks.json: networks.anvil needs uniswap and the TDAI token.');

export const ANVIL_UNISWAP = Object.freeze({
  deployer: '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
  weth: ANVIL_DATA.uniswap.weth,
  factory: ANVIL_DATA.uniswap.factory,
  positionManager: '0x2B574555158337Cd46d47c2Ca57E4698A1f04e70',
  router: ANVIL_DATA.uniswap.router,
  quoter: ANVIL_DATA.uniswap.quoter,
  /** Test token on the other side of the pool (the TestToken contract, 18 decimals). */
  swapToken: Object.freeze({
    symbol: ANVIL_TDAI.symbol,
    name: ANVIL_TDAI.name,
    decimals: ANVIL_TDAI.decimals,
    address: ANVIL_TDAI.address,
    /** Whole supply, minted to the deployer, which provides the pool's liquidity. */
    supply: 1_000_000n * 10n ** 18n,
  }),
  pool: Object.freeze({ fee: 3000, wethLiquidity: 100n * 10n ** 18n, tokenLiquidity: 300_000n * 10n ** 18n, tokenPerEth: 3000n }),
});

/** Token-list entry for TDAI, for registries that should allow swaps into it on Anvil. */
export const ANVIL_SWAP_TOKEN_ENTRY: TokenListEntry = Object.freeze({
  symbol: ANVIL_UNISWAP.swapToken.symbol,
  name: ANVIL_UNISWAP.swapToken.name,
  address: ANVIL_UNISWAP.swapToken.address,
  decimals: ANVIL_UNISWAP.swapToken.decimals,
  maxTransfer: '1000',
});

/**
 * Uniswap's official Sepolia deployment (networks.json networks.sepolia.uniswap), checked on-chain on
 * 2026-11-12. Testnet pools are thin and some are far off real-world prices; the best quote across
 * tiers is still the amount the swap really pays, and the minimum output enforces it.
 */
export const SEPOLIA_UNISWAP = Object.freeze({
  factory: NETWORK_DATA.sepolia.uniswap?.factory ?? '',
  router: NETWORK_DATA.sepolia.uniswap?.router ?? '',
  quoter: NETWORK_DATA.sepolia.uniswap?.quoter ?? '',
  weth: NETWORK_DATA.sepolia.uniswap?.weth ?? '',
});

/** Swaps are only offered where networks.json lists a deployment. */
export const UNISWAP: NetworkTable<UniswapConfig | undefined> = perNetwork((n) => n.uniswap);
