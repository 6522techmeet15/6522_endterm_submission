import type { TokenListEntry } from './token-list.js';
import { NETWORK_DATA, perNetwork, type NetworkTable } from './network-data.js';

function anvilToken(symbol: string): TokenListEntry {
  const token = NETWORK_DATA.anvil.tokens.find((t) => t.symbol === symbol);
  // error-message-ok: developer-only; networks.json must keep the local chain's test tokens
  if (!token) throw new Error(`packages/contracts/networks/networks.json: networks.anvil.tokens must list ${symbol}.`);
  return token;
}

const TUSD = anvilToken('TUSD');

/**
 * Local test token (`fixtures/test-token/TestToken.sol`). `pnpm deploy:test-token`
 * deploys it from Anvil dev account #9 at nonce 0, so on a fresh Anvil chain it always lands at
 * `address` (networks.json networks.anvil.tokens). Public dev addresses only; no keys.
 */
export const ANVIL_TEST_TOKEN = Object.freeze({
  symbol: TUSD.symbol,
  name: TUSD.name ?? TUSD.symbol,
  decimals: TUSD.decimals,
  address: TUSD.address,
  deployer: '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720',
  /** Anvil dev accounts #0–#2 each receive `amountEach` at deployment. */
  holders: Object.freeze([
    '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  ]),
  amountEach: 1_000_000_000n, // 1,000 TUSD (6 decimals)
});

/**
 * TRUSTED token lists per network, owned by the app (never by model output), from
 * packages/contracts/networks/networks.json. Only these tokens get a trusted symbol/name/decimals and
 * a transfer cap.
 */
export const TOKEN_LISTS: NetworkTable<readonly TokenListEntry[]> = perNetwork((n) => n.tokens);

/** Token symbols automatic payments may grant on each network, besides the native currency. */
export const AUTOMATIC_PAYMENT_TOKENS: NetworkTable<readonly string[]> = perNetwork((n) => n.automaticPaymentTokens);
