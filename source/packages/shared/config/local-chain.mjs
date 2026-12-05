// The local Anvil chain, defined once for everything that starts it or talks to it: `pnpm anvil`
// (scripts/chain/anvil.mjs), `ethps start`, the MCP server, the scripted e2e run and the page (networks.ts).
// Its port is ethps.toml ports.anvil. Plain JavaScript with no imports, so Node runs it as it is and the
// page can bundle it; types are in local-chain.d.mts.

export const ANVIL_CHAIN_ID = 31337;
export const ANVIL_HOST = "127.0.0.1";

/**
 * The saved chain, relative to the user data folder (the repository in a clone, where `.anvil/` is gitignored). A fresh chain on each start
 * broke MetaMask: it numbers new transactions after the ones it remembers, so Anvil queued them forever
 * and payments never confirmed. Saved every second, because on Windows Anvil is killed without the
 * chance to save on exit.
 */
export const ANVIL_STATE_FILE = ".anvil/mcp-state.json";

/** The chain's address on `port`. */
export function anvilRpcUrl(port) {
  return `http://${ANVIL_HOST}:${port}`;
}

/**
 * Anvil's arguments: the chain ID, loopback only, `port`, no CORS, and the saved chain unless `stateFile`
 * is null. Anvil answers every website by default (Access-Control-Allow-Origin: *), so any page the user
 * has open could call it; --no-cors makes the browser refuse those calls. Nothing here needs CORS: the
 * page reaches the chain through the chat server's /rpc relay, and MetaMask is an extension.
 */
export function anvilArgs(port, stateFile) {
  const args = ["--chain-id", String(ANVIL_CHAIN_ID), "--host", ANVIL_HOST, "--port", String(port), "--no-cors"];
  if (stateFile !== null) args.push("--state", stateFile, "--state-interval", "1");
  return args;
}
