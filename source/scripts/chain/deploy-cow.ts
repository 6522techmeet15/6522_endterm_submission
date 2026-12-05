/**
 * Deploys CoW Protocol's settlement contract (the unmodified official bytecode in
 * fixtures/cow) onto a local Anvil chain, so limit orders can be tested without any
 * outside service. Run it after `pnpm deploy:uniswap` (the orders use its WETH and TDAI, and the
 * market check uses its pool).
 *
 * Usage: `pnpm anvil`, `pnpm deploy:uniswap`, then `pnpm deploy:cow` (RPC_URL defaults to the local
 * chain on ethps.toml `ports.anvil`). Also imported by the Anvil limit-order integration tests.
 *
 * Side effects: transactions from Anvil dev account #3, which the node itself unlocks (no private
 * key is used): the GPv2AllowListAuthentication implementation at nonce 0, GPv2Settlement at
 * nonce 1 (it creates its GPv2VaultRelayer), then `initializeManager(#3)` and `addSolver(#3)`. On a
 * fresh chain the addresses always match ANVIL_COW in packages/shared/config/cow.ts (checked by the
 * integration test). Cleanup: restart Anvil.
 *
 * The fixtures are `bytecode` only, copied unmodified from `@cowprotocol/contracts@1.8.0`
 * (`deployments/sepolia/GPv2Settlement.json` and `GPv2AllowListAuthentication_Implementation.json`;
 * checked 2026-11-21 against the package's registry integrity and the code live on Sepolia). Local
 * Anvil only: never deploy these copies to a public network.
 *
 * Only `ethers`, Node built-ins and the settings loaders are imported, so Node can run this file directly.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { AbiCoder, getAddress, getCreateAddress, Interface, keccak256 } from "ethers";
import { anvilRpcUrl } from "../../packages/shared/config/local-chain.mjs";
import { loadSettings } from "../../packages/shared/config/settings.mjs";

export interface Eip1193Like {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface CowDeployment {
  readonly authenticator: string;
  readonly settlement: string;
  readonly vaultRelayer: string;
}

/** Anvil dev account #3 (its own: the price feed uses #7, Uniswap #8, the test token #9): deployer, allow-list manager and the only solver. Public address only. */
export const COW_DEPLOYER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
/** Settlement's constructor needs a Balancer Vault address; erc20-balance orders never call it. */
export const COW_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";

/** Where each contract lands when deployed from COW_DEPLOYER at nonces 0-1. */
export function expectedCowAddresses(): CowDeployment {
  const authenticator = getCreateAddress({ from: COW_DEPLOYER, nonce: 0 });
  const settlement = getCreateAddress({ from: COW_DEPLOYER, nonce: 1 });
  // A contract's first CREATE uses nonce 1 (EIP-161).
  const vaultRelayer = getCreateAddress({ from: settlement, nonce: 1 });
  return { authenticator, settlement, vaultRelayer };
}

function bytecode(name: string): string {
  const file = new URL(`../../fixtures/cow/${name}.json`, import.meta.url);
  const artifact = JSON.parse(readFileSync(file, "utf8")) as { bytecode: string; bytecodeKeccak256: string };
  // Guards against an accidentally edited copy; provenance is documented next to the files.
  if (keccak256(artifact.bytecode) !== artifact.bytecodeKeccak256) throw new Error(`${name}.json bytecode does not match its recorded hash.`);
  return artifact.bytecode;
}

const coder = AbiCoder.defaultAbiCoder();
const iface = new Interface([
  "function initializeManager(address manager)",
  "function addSolver(address solver)",
  "function isSolver(address prospectiveSolver) view returns (bool)",
  "function vaultRelayer() view returns (address)",
]);

async function send(rpc: Eip1193Like, tx: { to?: string; data: string }): Promise<string | null> {
  const hash = (await rpc.request({
    method: "eth_sendTransaction",
    params: [{ from: COW_DEPLOYER, ...(tx.to ? { to: tx.to } : {}), data: tx.data }],
  })) as string;
  for (let i = 0; i < 100; i++) {
    const receipt = (await rpc.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status: string; contractAddress: string | null } | null;
    if (receipt) {
      if (receipt.status !== "0x1") throw new Error(`Deploy transaction ${hash} failed on the local chain. Restart Anvil, run pnpm deploy:uniswap, then try again.`);
      return receipt.contractAddress;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Deploy transaction ${hash} was not confirmed in time. Check that Anvil is running, then try again.`);
}

/** Deploys on a fresh Anvil chain. Refuses any other chain and a used deployer account. */
export async function deployCow(rpc: Eip1193Like): Promise<CowDeployment> {
  const chainId = Number(await rpc.request({ method: "eth_chainId" }));
  if (chainId !== 31337) throw new Error(`Refusing to deploy: chain ID is ${chainId}, but only local Anvil (31337) is allowed. Start it with pnpm anvil, then try again.`);
  const nonce = Number(await rpc.request({ method: "eth_getTransactionCount", params: [COW_DEPLOYER, "latest"] }));
  if (nonce !== 0) {
    throw new Error(`Account #3 has already sent ${nonce} transactions, so the contracts would not land at their fixed addresses. Restart Anvil, then try again.`);
  }
  const a = expectedCowAddresses();
  const auth = await send(rpc, { data: bytecode("GPv2AllowListAuthentication") });
  if (!auth || getAddress(auth) !== a.authenticator) throw new Error(`The allow-list contract landed at ${auth} instead of ${a.authenticator}. Restart Anvil, then try again.`);
  const settlement = await send(rpc, { data: `${bytecode("GPv2Settlement")}${coder.encode(["address", "address"], [a.authenticator, COW_VAULT]).slice(2)}` });
  if (!settlement || getAddress(settlement) !== a.settlement) throw new Error(`The settlement contract landed at ${settlement} instead of ${a.settlement}. Restart Anvil, then try again.`);
  await send(rpc, { to: a.authenticator, data: iface.encodeFunctionData("initializeManager", [COW_DEPLOYER]) });
  await send(rpc, { to: a.authenticator, data: iface.encodeFunctionData("addSolver", [COW_DEPLOYER]) });

  const relayerData = (await rpc.request({ method: "eth_call", params: [{ to: a.settlement, data: iface.encodeFunctionData("vaultRelayer") }, "latest"] })) as string;
  const [relayer] = iface.decodeFunctionResult("vaultRelayer", relayerData) as unknown as [string];
  if (getAddress(relayer) !== a.vaultRelayer) throw new Error(`The vault relayer is ${relayer} instead of ${a.vaultRelayer}. Restart Anvil, then try again.`);
  return a;
}

function httpRpc(url: string): Eip1193Like {
  let id = 0;
  return {
    async request({ method, params = [] }) {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      // error-message-ok: developer script; shows the local node's own error
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const url = process.env.RPC_URL ?? anvilRpcUrl(loadSettings()["ports.anvil"]);
  deployCow(httpRpc(url))
    .then((d) => {
      console.log(`CoW Protocol deployed on ${url}:`);
      console.log(`  settlement     ${d.settlement}`);
      console.log(`  vault relayer  ${d.vaultRelayer}`);
      console.log(`  authenticator  ${d.authenticator} (solver: ${COW_DEPLOYER})`);
      console.log("Next: `pnpm cow:stub` runs the local order book (it also fills orders).");
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
