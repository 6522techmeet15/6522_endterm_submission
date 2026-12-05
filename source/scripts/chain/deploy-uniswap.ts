/**
 * Deploys real Uniswap v3 (the unmodified official bytecode in fixtures/uniswap) plus a
 * WETH/TDAI pool onto a local Anvil chain, so swaps can be tested without any outside service.
 *
 * Usage: `pnpm anvil` in one terminal, then `pnpm deploy:uniswap` (RPC_URL defaults to the local
 * chain on ethps.toml ports.anvil). Also imported by the Anvil swap integration tests.
 *
 * Side effects: transactions from Anvil dev account #8, which the node itself unlocks (no private
 * key is used): WETH9, factory, position manager, SwapRouter02, QuoterV2 and the TDAI test token
 * at nonces 0-5, then a 0.3% WETH/TDAI pool at 1 ETH = 3000 TDAI with 100 WETH + 300,000 TDAI of
 * full-range liquidity. On a fresh chain the addresses always match ANVIL_UNISWAP in
 * packages/shared/config/uniswap.ts (checked by the integration test). Cleanup: restart Anvil.
 *
 * Only `ethers` and Node built-ins are imported, so Node can run this file directly.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AbiCoder, getAddress, getCreateAddress, Interface, keccak256 } from 'ethers';
import { ANVIL_CHAIN_ID, anvilRpcUrl } from '../../packages/shared/config/local-chain.mjs';
import { loadSettings } from '../../packages/shared/config/settings.mjs';

export interface Eip1193Like {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface UniswapDeployment {
  readonly weth: string;
  readonly factory: string;
  readonly positionManager: string;
  readonly router: string;
  readonly quoter: string;
  readonly token: string;
  readonly pool: string;
}

/** Anvil dev account #8. Public address only. */
export const DEPLOYER = '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f';
export const POOL_FEE = 3000;
const TOKEN_SUPPLY = 1_000_000n * 10n ** 18n;
const WETH_LIQUIDITY = 100n * 10n ** 18n;
const TOKEN_LIQUIDITY = 300_000n * 10n ** 18n;
const TOKEN_PER_ETH = 3000n;
// Full range for the 0.3% tier (tick spacing 60).
const MIN_TICK = -887220;
const MAX_TICK = 887220;

/** Where each contract lands when deployed from DEPLOYER at nonces 0-5. */
export function expectedAddresses(): Omit<UniswapDeployment, 'pool'> {
  const at = (nonce: number) => getCreateAddress({ from: DEPLOYER, nonce });
  return { weth: at(0), factory: at(1), positionManager: at(2), router: at(3), quoter: at(4), token: at(5) };
}

function bytecode(name: string): string {
  const file = new URL(`../../fixtures/uniswap/${name}.json`, import.meta.url);
  const artifact = JSON.parse(readFileSync(file, 'utf8')) as { bytecode: string; bytecodeKeccak256: string };
  // Guards against an accidentally edited copy; provenance is documented next to the files.
  if (keccak256(artifact.bytecode) !== artifact.bytecodeKeccak256) throw new Error(`${name}.json bytecode does not match its recorded hash.`);
  return artifact.bytecode;
}

function testTokenBytecode(): string {
  const file = new URL('../../fixtures/test-token/TestToken.json', import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { bytecode: string }).bytecode;
}

const coder = AbiCoder.defaultAbiCoder();
const iface = new Interface([
  'function deposit() payable',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)',
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
  'function increaseObservationCardinalityNext(uint16 observationCardinalityNext)',
]);

/** Price-history slots the pool keeps, so the access layer's fair-price check can read an average. */
export const POOL_OBSERVATION_CARDINALITY = 100;
/**
 * How far the deploy moves Anvil's clock after adding liquidity: at least an hour, and twice
 * ethps.toml wallet.swap_price_window_s, so the fair-price check's average window is always covered.
 */
export function poolHistorySeconds(priceWindowSeconds: number = loadSettings()['wallet.swap_price_window_s']): number {
  return Math.max(3600, 2 * priceWindowSeconds);
}

function sqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

async function send(rpc: Eip1193Like, tx: { to?: string; data: string; value?: bigint }): Promise<string | null> {
  const hash = (await rpc.request({
    method: 'eth_sendTransaction',
    params: [{ from: DEPLOYER, ...(tx.to ? { to: tx.to } : {}), data: tx.data, ...(tx.value ? { value: `0x${tx.value.toString(16)}` } : {}) }],
  })) as string;
  for (let i = 0; i < 100; i++) {
    const receipt = (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as {
      status: string;
      contractAddress: string | null;
    } | null;
    if (receipt) {
      if (receipt.status !== '0x1') throw new Error(`Transaction ${hash} reverted.`);
      return receipt.contractAddress;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`No receipt for ${hash}.`);
}

async function deploy(rpc: Eip1193Like, code: string, expected: string, args = '0x'): Promise<string> {
  const address = await send(rpc, { data: `${code}${args.slice(2)}` });
  if (!address || getAddress(address) !== expected) throw new Error(`Contract landed at ${address}, expected ${expected}.`);
  return expected;
}

/** Deploys everything on a fresh Anvil chain. Refuses any other chain and a used deployer account. */
export async function deployUniswap(rpc: Eip1193Like, historySeconds: number = poolHistorySeconds()): Promise<UniswapDeployment> {
  const chainId = Number(await rpc.request({ method: 'eth_chainId' }));
  // error-message-ok: developer-only; a deploy script run by hand against the wrong chain
  if (chainId !== ANVIL_CHAIN_ID) throw new Error(`Refusing to deploy: chain ID is ${chainId}, expected local Anvil (${ANVIL_CHAIN_ID}). Start the local chain with pnpm anvil (or point RPC_URL at it), then run this again.`);
  const nonce = Number(await rpc.request({ method: 'eth_getTransactionCount', params: [DEPLOYER, 'latest'] }));
  if (nonce !== 0) {
    throw new Error(`Account #8 has already sent transactions (nonce ${nonce}), so the contracts would not land at their fixed addresses. Restart Anvil.`);
  }

  const a = expectedAddresses();
  const address = (x: string) => coder.encode(['address'], [x]).slice(2);
  await deploy(rpc, bytecode('WETH9'), a.weth);
  await deploy(rpc, bytecode('UniswapV3Factory'), a.factory);
  // The position manager's NFT descriptor is only used for token URIs; none is needed here.
  await deploy(rpc, bytecode('NonfungiblePositionManager'), a.positionManager, `0x${address(a.factory)}${address(a.weth)}${address('0x0000000000000000000000000000000000000000')}`);
  // SwapRouter02 also supports Uniswap v2 pools; with no v2 factory, only v3 routes exist.
  await deploy(
    rpc,
    bytecode('SwapRouter02'),
    a.router,
    `0x${address('0x0000000000000000000000000000000000000000')}${address(a.factory)}${address(a.positionManager)}${address(a.weth)}`,
  );
  await deploy(rpc, bytecode('QuoterV2'), a.quoter, `0x${address(a.factory)}${address(a.weth)}`);
  await deploy(
    rpc,
    testTokenBytecode(),
    a.token,
    coder.encode(['string', 'string', 'uint8', 'address[]', 'uint256'], ['Test DAI', 'TDAI', 18, [DEPLOYER], TOKEN_SUPPLY]),
  );

  // Uniswap orders a pool's tokens by address; the price is token1 per token0 as a Q64.96 square root.
  const wethIsToken0 = BigInt(a.weth) < BigInt(a.token);
  const [token0, token1] = wethIsToken0 ? [a.weth, a.token] : [a.token, a.weth];
  const sqrtPriceX96 = wethIsToken0 ? sqrt(TOKEN_PER_ETH << 192n) : sqrt((1n << 192n) / TOKEN_PER_ETH);
  await send(rpc, { to: a.positionManager, data: iface.encodeFunctionData('createAndInitializePoolIfNecessary', [token0, token1, POOL_FEE, sqrtPriceX96]) });

  await send(rpc, { to: a.weth, data: iface.encodeFunctionData('deposit'), value: WETH_LIQUIDITY });
  await send(rpc, { to: a.weth, data: iface.encodeFunctionData('approve', [a.positionManager, WETH_LIQUIDITY]) });
  await send(rpc, { to: a.token, data: iface.encodeFunctionData('approve', [a.positionManager, TOKEN_LIQUIDITY]) });
  const block = (await rpc.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })) as { timestamp: string };
  const [amount0, amount1] = wethIsToken0 ? [WETH_LIQUIDITY, TOKEN_LIQUIDITY] : [TOKEN_LIQUIDITY, WETH_LIQUIDITY];
  await send(rpc, {
    to: a.positionManager,
    data: iface.encodeFunctionData('mint', [
      {
        token0,
        token1,
        fee: POOL_FEE,
        tickLower: MIN_TICK,
        tickUpper: MAX_TICK,
        amount0Desired: amount0,
        amount1Desired: amount1,
        amount0Min: 0n,
        amount1Min: 0n,
        recipient: DEPLOYER,
        deadline: BigInt(block.timestamp) + 3600n,
      },
    ]),
  });

  const poolData = (await rpc.request({
    method: 'eth_call',
    params: [{ to: a.factory, data: iface.encodeFunctionData('getPool', [token0, token1, POOL_FEE]) }, 'latest'],
  })) as string;
  const [pool] = iface.decodeFunctionResult('getPool', poolData) as unknown as [string];

  // A new pool remembers one price point. Keep more, and let time pass at the starting price, so the
  // fair-price check's time-weighted average is readable straight away.
  await send(rpc, { to: pool, data: iface.encodeFunctionData('increaseObservationCardinalityNext', [POOL_OBSERVATION_CARDINALITY]) });
  await rpc.request({ method: 'evm_increaseTime', params: [historySeconds] });
  await rpc.request({ method: 'evm_mine', params: [] });
  return { ...a, pool: getAddress(pool) };
}

function httpRpc(url: string): Eip1193Like {
  let id = 0;
  return {
    async request({ method, params = [] }) {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rpc = httpRpc(process.env.RPC_URL ?? anvilRpcUrl(loadSettings()['ports.anvil']));
  const expected = expectedAddresses();
  const existing = (await rpc.request({ method: 'eth_getCode', params: [expected.router, 'latest'] })) as string;
  if (existing !== '0x') {
    console.log(`Uniswap already deployed (router at ${expected.router}).`);
  } else {
    const d = await deployUniswap(rpc);
    console.log('Uniswap v3 deployed on local Anvil:');
    for (const [name, value] of Object.entries(d)) console.log(`  ${name.padEnd(16)} ${value}`);
    console.log('Pool: WETH/TDAI 0.3%, 1 ETH = 3000 TDAI, 100 WETH + 300,000 TDAI liquidity.');
    console.log(`Pool keeps ${POOL_OBSERVATION_CARDINALITY} price points; chain clock moved ${poolHistorySeconds() / 60} minutes ahead.`);
  }
}
