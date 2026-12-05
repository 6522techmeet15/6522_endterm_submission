/**
 * Copies the runtime code of MetaMask's Delegation Framework v1.3.0 (the contracts pinned in
 * packages/shared/config/delegation.ts) from Sepolia into fixtures/delegation-framework,
 * so Anvil tests run against the exact deployed code with no outside service.
 *
 * Usage (once, or to re-check): `node --experimental-strip-types scripts/chain/fetch-delegation-code.ts [RPC_URL]`
 * RPC_URL defaults to Sepolia's public node in packages/contracts/networks/networks.json (it sees only
 * eth_getCode / eth_chainId calls for these public contract addresses).
 *
 * Every code hash must equal the pinned hash, otherwise nothing is written.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { keccak256 } from 'ethers';
import { DELEGATION_CODE_SOURCE_CHAIN_ID, DELEGATION_FRAMEWORK_V1_3_0, delegationFrameworkOn } from '../../packages/shared/config/delegation-pins.ts';

const networks = JSON.parse(readFileSync(new URL('../../packages/contracts/networks/networks.json', import.meta.url), 'utf8')).networks;
const rpcUrl: string = process.argv[2] ?? networks.sepolia.publicRpcUrl;

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

const fw = delegationFrameworkOn(DELEGATION_FRAMEWORK_V1_3_0, DELEGATION_CODE_SOURCE_CHAIN_ID)!; // Sepolia's version and code (networks.json networks.sepolia.delegationFramework)
if ((await rpc('eth_chainId', [])) !== '0xaa36a7') throw new Error('RPC is not Sepolia.');
const contracts: Record<string, { name: string; code: string; codeHash: string }> = {};
const named: [string, string][] = [
  ['DelegationManager', fw.delegationManager],
  ['EIP7702StatelessDeleGator', fw.statelessDelegator],
  ...Object.entries(fw.enforcers),
];
for (const [name, address] of named) {
  const code = (await rpc('eth_getCode', [address, 'latest'])) as string;
  const hash = keccak256(code);
  if (hash !== fw.codeHashes[address.toLowerCase()]) throw new Error(`${name} at ${address}: code hash ${hash} differs from the pinned hash.`);
  contracts[address] = { name, code, codeHash: hash };
}
const out = new URL('../../fixtures/delegation-framework/v1.3.0.json', import.meta.url);
writeFileSync(out, `${JSON.stringify({ version: fw.version, source: 'Sepolia eth_getCode', fetchedAt: new Date().toISOString().slice(0, 10), contracts }, null, 1)}\n`);
console.log(`Wrote ${Object.keys(contracts).length} contracts to ${out.pathname}`);
