import { perNetwork, type NetworkKey, type NetworkTable } from './network-data.js';
import { DELEGATION_CODE_SOURCE_CHAIN_ID, DELEGATION_FRAMEWORK_V1_3_0, delegationFrameworkOn, type DelegationFrameworkConfig, type DelegationFrameworkPins } from './delegation-pins.js';

export * from './delegation-pins.js';

const VERSIONS: Readonly<Record<string, DelegationFrameworkPins>> = Object.freeze({ '1.3.0': DELEGATION_FRAMEWORK_V1_3_0 });

/**
 * Per network, from networks.json delegationFramework (required: automatic payments and MetaMask
 * automations need it), with that chain's code hashes. Anvil uses the same addresses and Sepolia's code
 * after `pnpm deploy:delegation`.
 */
export const DELEGATION_FRAMEWORK: NetworkTable<DelegationFrameworkConfig> = perNetwork((n) => {
  const pins = VERSIONS[n.delegationFramework];
  // error-message-ok: developer-only; a networks.json entry naming an unpinned version stops the app at load
  if (!pins) throw new Error(`packages/contracts/networks/networks.json: networks.${n.key}.delegationFramework "${n.delegationFramework}" is not a version delegation.ts pins.`);
  const config = delegationFrameworkOn(pins, n.local ? DELEGATION_CODE_SOURCE_CHAIN_ID : (n.chainId as number));
  // error-message-ok: developer-only; a new network needs its chain-bound code hashes pinned
  if (!config) throw new Error(`packages/shared/config/delegation-pins.ts: no code hashes for networks.${n.key} (chain ${n.chainId}); read them on that chain and pin them in chainCodeHashes.`);
  return config;
});

/** The framework for `key` (a network networks.json lists, as settings already checked). */
export function delegationFrameworkFor(key: NetworkKey): DelegationFrameworkConfig {
  const config = DELEGATION_FRAMEWORK[key];
  // error-message-ok: developer-only; network.name is checked against networks.json at start
  if (!config) throw new Error(`Network "${key}" is not in packages/contracts/networks/networks.json.`);
  return config;
}
