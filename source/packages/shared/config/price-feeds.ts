import { NETWORK_DATA, perNetwork, type NetworkTable } from './network-data.js';

/**
 * TRUSTED price feeds per network, owned by the app (never by model output). A dollar amount the user
 * typed ("pay $10 to Rahul") is converted to ETH with the ETH/USD feed named here, read with a plain
 * `eth_call` through the RPC the app already uses: no price API and no team-run service.
 *
 * Before the first conversion the app checks that the contract at `ethUsd` reports exactly
 * `decimals` and `description`; any difference refuses the conversion.
 */
export interface PriceFeedConfig {
  /** Chainlink AggregatorV3Interface for ETH / USD. */
  readonly ethUsd: string;
  readonly decimals: number;
  readonly description: string;
  /** Where the price comes from, for the card ("Chainlink price feed", "Local test price feed"). */
  readonly label: string;
}

/**
 * Local test feed made by `pnpm deploy:price-feed` (`scripts/chain/deploy-price-feed.sh`) from Anvil dev
 * account #7 at nonce 0 on a fresh chain, so the address never changes. It starts at 1 ETH = $3,000
 * and anyone can change it with `updateAnswer(int256)`: that is what local tests use to move or age the
 * price. Public dev addresses only; no keys.
 */
const ANVIL_FEED = NETWORK_DATA.anvil.priceFeed;
// error-message-ok: developer-only; networks.json must keep the local chain's price feed
if (!ANVIL_FEED) throw new Error('packages/contracts/networks/networks.json: networks.anvil needs a priceFeed.');

export const ANVIL_PRICE_FEED = Object.freeze({
  deployer: '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
  ethUsd: ANVIL_FEED.ethUsd,
  decimals: ANVIL_FEED.decimals,
  description: ANVIL_FEED.description,
  label: ANVIL_FEED.label,
  initialAnswer: 3000_00000000n,
});

/** Chainlink's ETH / USD feed on Sepolia (networks.json networks.sepolia.priceFeed), checked on 2026-11-21. */
export const SEPOLIA_PRICE_FEED: PriceFeedConfig = NETWORK_DATA.sepolia.priceFeed as PriceFeedConfig;

/** Dollar amounts are only offered where networks.json lists a feed. */
export const PRICE_FEEDS: NetworkTable<PriceFeedConfig | undefined> = perNetwork((n) => n.priceFeed);
