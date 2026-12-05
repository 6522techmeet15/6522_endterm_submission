#!/usr/bin/env node
/* global process, console */
/**
 * The local chain on ethps.toml ports.anvil, keeping its chain in .anvil/ between runs like `ethps start`
 * and the MCP server do, so all three use the same chain.
 *
 *   node scripts/chain/anvil.mjs              start Anvil (pnpm anvil)
 *   node scripts/chain/anvil.mjs --reset      delete the saved chain; the next start is fresh (pnpm anvil:reset)
 *   node scripts/chain/anvil.mjs --rpc-url    print the chain's address (the deploy scripts)
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { freeLoopbackPort, startAnvilGuard, waitForAnvil } from "../../packages/shared/config/anvil-guard.mjs";
import { ANVIL_STATE_FILE, anvilArgs, anvilRpcUrl } from "../../packages/shared/config/local-chain.mjs";

/** How long Anvil may take to answer (a large saved chain loads slowly). */
const CHAIN_START_WAIT_MS = 60_000;
import { DATA_DIR, loadSettings, SettingsError } from "../../packages/shared/config/settings.mjs";

/** ports.anvil, or exit with the settings' message (it names the setting and the fix). */
function anvilPort() {
  try {
    return loadSettings()["ports.anvil"];
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

const flag = process.argv[2];
if (flag === "--reset") {
  rmSync(join(DATA_DIR, ANVIL_STATE_FILE), { force: true });
} else if (flag === "--rpc-url") {
  console.log(anvilRpcUrl(anvilPort()));
} else {
  // Anvil listens on a free internal port; the guard (packages/shared/config/anvil-guard.mjs) takes
  // ports.anvil and lets through only programs on this computer and wallet extensions, not web pages.
  const port = anvilPort();
  const internalPort = await freeLoopbackPort();
  mkdirSync(dirname(join(DATA_DIR, ANVIL_STATE_FILE)), { recursive: true });
  const child = spawn("anvil", anvilArgs(internalPort, ANVIL_STATE_FILE), { cwd: DATA_DIR, stdio: "inherit" });
  let exited = false;
  child.on("error", () => {
    console.error("Anvil could not start because Foundry is not installed. Install it from https://getfoundry.sh, then run pnpm anvil again.");
    process.exit(1);
  });
  child.on("exit", (code) => {
    exited = true;
    process.exit(code ?? 1);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal === "SIGHUP" ? "SIGTERM" : signal));
  if (!(await waitForAnvil(anvilRpcUrl(internalPort), CHAIN_START_WAIT_MS, () => exited))) {
    console.error(`Anvil did not start within ${CHAIN_START_WAIT_MS / 1000} seconds. Run pnpm anvil again; if it keeps failing, run pnpm anvil:reset to start a fresh chain.`);
    child.kill();
    process.exit(1);
  }
  try {
    await startAnvilGuard({ port, upstreamPort: internalPort });
  } catch {
    console.error(`The local chain cannot use port ${port}: another program is using it. Stop that program, or set ports.anvil in ethps.local.toml (or ETHPS_ANVIL_PORT) to a free port, then run pnpm anvil again.`);
    child.kill();
    process.exit(1);
  }
  console.log(`Local chain on ${anvilRpcUrl(port)} (programs on this computer and wallet extensions only).`);
}
