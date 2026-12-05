/**
 * Puts MetaMask's Delegation Framework v1.3.0 (exact Sepolia runtime code, from
 * fixtures/delegation-framework/v1.3.0.json) at its usual addresses on a local Anvil
 * chain, so automatic payments can be tested with no outside service.
 *
 * Usage: `pnpm anvil` in one terminal, then `pnpm deploy:delegation` (RPC_URL defaults to the local
 * chain on ethps.toml ports.anvil). Also imported by the Anvil delegation integration tests.
 *
 * How: `anvil_setCode` for each contract (no constructor runs). DelegationManager's owner slot is
 * therefore empty (no one can pause it locally) and its EIP-712 domain uses Anvil's chain ID. The
 * enforcers and the EIP-7702 delegator keep no constructor state. Cleanup: restart Anvil.
 *
 * Only Node built-ins and plain JavaScript modules are imported, so Node can run this file directly.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { anvilRpcUrl } from '../../packages/shared/config/local-chain.mjs';
import { loadSettings } from '../../packages/shared/config/settings.mjs';

export interface Eip1193Like {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

interface Fixture {
  readonly version: string;
  readonly contracts: Readonly<Record<string, { readonly name: string; readonly code: string; readonly codeHash: string }>>;
}

export function delegationFixture(): Fixture {
  const file = new URL('../../fixtures/delegation-framework/v1.3.0.json', import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8')) as Fixture;
}

/** Returns contract name -> address. */
export async function deployDelegationFramework(provider: Eip1193Like): Promise<Record<string, string>> {
  const fixture = delegationFixture();
  const out: Record<string, string> = {};
  for (const [address, { name, code }] of Object.entries(fixture.contracts)) {
    await provider.request({ method: 'anvil_setCode', params: [address, code] });
    const onChain = (await provider.request({ method: 'eth_getCode', params: [address, 'latest'] })) as string;
    if (onChain.toLowerCase() !== code.toLowerCase()) throw new Error(`${name}: code not set at ${address}.`);
    out[name] = address;
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const url = process.env.RPC_URL ?? anvilRpcUrl(loadSettings()['ports.anvil']);
  let id = 0;
  const provider: Eip1193Like = {
    async request({ method, params = [] }) {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    },
  };
  const deployed = await deployDelegationFramework(provider);
  console.log(`Delegation Framework ${delegationFixture().version} on ${url}:`);
  for (const [name, address] of Object.entries(deployed)) console.log(`  ${name.padEnd(36)} ${address}`);
}
