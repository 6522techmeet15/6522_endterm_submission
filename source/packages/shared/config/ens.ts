import { perNetwork, type NetworkTable } from './network-data.js';

/**
 * TRUSTED ENS registries per network, owned by the app (never by model output). An ENS name the user
 * typed ("send 0.1 ETH to alice.eth") is looked up in the registry named here, with plain `eth_call`s
 * through the RPC the app already uses: no ENS API and no team-run service.
 *
 * A name is looked up on the app's own network only. On a test network a name belongs to whoever
 * registered it there, not to the owner of the same name on mainnet, so the card names the network.
 */
export interface EnsConfig {
  /** The ENS registry: `resolver(bytes32 node)` gives the resolver that holds the name's address. */
  readonly registry: string;
}

/** ENS names are only looked up where networks.json lists a registry (Sepolia; not the local Anvil chain). */
export const ENS_REGISTRIES: NetworkTable<EnsConfig | undefined> = perNetwork((n) => n.ens);
