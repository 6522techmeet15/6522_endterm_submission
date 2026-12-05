import { NODE_READS } from "../walletconnect/walletconnect.js";
import type { Eip1193Provider } from "./eip1193-wallet.js";

/**
 * The wallet for everything it must do itself (accounts, chain, signing, sending), and the network's node for plain
 * reads. On the local chain, MetaMask turns "latest" into the block number it last saw and keeps answers per block
 * number, so after anvil_setBalance (no new block) or a block it has not noticed yet, the page read an old balance and
 * an old block time until it was reloaded. The node answers "latest" from its own head.
 */
export function readsFromNode(wallet: Eip1193Provider, node: Eip1193Provider, reads: readonly string[] = NODE_READS): Eip1193Provider {
  const routed = new Set(reads);
  return {
    request: (args) => (routed.has(args.method) ? node.request(args) : wallet.request(args)),
    ...(wallet.on ? { on: (event: string, listener: (...args: unknown[]) => void) => wallet.on!(event, listener) } : {}),
    ...(wallet.removeListener ? { removeListener: (event: string, listener: (...args: unknown[]) => void) => wallet.removeListener!(event, listener) } : {}),
  };
}
