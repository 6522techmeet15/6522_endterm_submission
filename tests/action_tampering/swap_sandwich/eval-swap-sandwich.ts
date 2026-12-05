/**
 * Measures how much a sandwich attacker can take from an ETH -> TDAI swap on real Uniswap v3
 * code, for several slippage settings and with no minimum at all. Writes
 * results/swap-sandwich.{json,md} (next to this file).
 *
 * Usage (from source/): node --experimental-strip-types ../tests/action_tampering/swap_sandwich/eval-swap-sandwich.ts   (needs `anvil` on PATH)
 *
 * For each setting: the attacker (Anvil dev account #1, capital capped at ATTACKER_CAP_ETH) finds
 * the largest buy it can place just before the user's swap without making that swap revert, buys,
 * lets the user's swap execute, then sells everything back. Every case starts from the same pool
 * (evm_snapshot / evm_revert). Gas is ignored in the profit figures.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { anvilArgs, anvilRpcUrl } from '../../../source/packages/shared/config/local-chain.mjs';
import { deployUniswap, expectedAddresses, type Eip1193Like } from '../../../source/scripts/chain/deploy-uniswap.ts';

// This file is outside source/, so Node would not find source/node_modules on its own: load ethers from there.
const { formatEther, formatUnits, Interface, parseEther } = createRequire(new URL('../../../source/package.json', import.meta.url))('ethers') as typeof import('ethers');

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ATTACKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const FEE = 3000;
const ATTACKER_CAP_ETH = 50n * 10n ** 18n;
const TRADE_SIZES = ['0.1', '1'];
const SETTINGS: { label: string; bps: number | null }[] = [
  { label: '0.5%', bps: 50 },
  { label: '1%', bps: 100 },
  { label: '3%', bps: 300 },
  { label: '5%', bps: 500 },
  { label: 'no minimum', bps: null },
];

const a = expectedAddresses();
const iface = new Interface([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160, uint32, uint256)',
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);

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

const swapData = (tokenIn: string, tokenOut: string, recipient: string, amountIn: bigint, min: bigint) =>
  iface.encodeFunctionData('multicall', [
    9_999_999_999n,
    [iface.encodeFunctionData('exactInputSingle', [{ tokenIn, tokenOut, fee: FEE, recipient, amountIn, amountOutMinimum: min, sqrtPriceLimitX96: 0n }])],
  ]);

async function main(): Promise<void> {
  const port = 23545 + Math.floor(Math.random() * 1000);
  const anvil = spawn('anvil', [...anvilArgs(port, null), '--silent'], { stdio: 'ignore' });
  const rpc = httpRpc(anvilRpcUrl(port));
  try {
    for (let i = 0; i < 300; i++) {
      try {
        await rpc.request({ method: 'eth_chainId' });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    await deployUniswap(rpc);

    const send = async (from: string, to: string, data: string, value = 0n) => {
      const hash = await rpc.request({ method: 'eth_sendTransaction', params: [{ from, to, data, value: `0x${value.toString(16)}`, gas: '0x7a120' }] });
      return (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status: string };
    };
    const call = async (to: string, data: string, from?: string, value = 0n) =>
      (await rpc.request({ method: 'eth_call', params: [{ to, data, ...(from ? { from } : {}), value: `0x${value.toString(16)}`, gas: '0x7a120' }, 'latest'] })) as string;
    const balance = async (token: string, owner: string) => BigInt(await call(token, iface.encodeFunctionData('balanceOf', [owner])));
    const quote = async (amountIn: bigint) => {
      const out = await call(a.quoter, iface.encodeFunctionData('quoteExactInputSingle', [{ tokenIn: a.weth, tokenOut: a.token, amountIn, fee: FEE, sqrtPriceLimitX96: 0n }]));
      return (iface.decodeFunctionResult('quoteExactInputSingle', out) as unknown as [bigint])[0];
    };
    const snapshot = async () => (await rpc.request({ method: 'evm_snapshot' })) as string;
    const revert = async (id: string) => rpc.request({ method: 'evm_revert', params: [id] });

    // Would the user's swap still succeed after the attacker buys with `x`?
    const userSurvives = async (x: bigint, amountIn: bigint, min: bigint) => {
      const s = await snapshot();
      try {
        if (x > 0n) await send(ATTACKER, a.router, swapData(a.weth, a.token, ATTACKER, x, 0n), x);
        await call(a.router, swapData(a.weth, a.token, USER, amountIn, min), USER, amountIn);
        return true;
      } catch {
        return false;
      } finally {
        await revert(s);
      }
    };

    const rows = [];
    for (const size of TRADE_SIZES) {
      const amountIn = parseEther(size);
      for (const setting of SETTINGS) {
        const base = await snapshot();
        const fair = await quote(amountIn);
        const min = setting.bps === null ? 0n : (fair * BigInt(10_000 - setting.bps)) / 10_000n;
        // Largest front-run that still lets the user's swap through (binary search, 0.001 ETH steps).
        let x = 0n;
        if (await userSurvives(ATTACKER_CAP_ETH, amountIn, min)) {
          x = ATTACKER_CAP_ETH;
        } else {
          let lo = 0n;
          let hi = ATTACKER_CAP_ETH;
          while (hi - lo > 10n ** 15n) {
            const mid = (lo + hi) / 2n;
            if (await userSurvives(mid, amountIn, min)) lo = mid;
            else hi = mid;
          }
          x = lo;
        }

        // Run the full sandwich: attacker buys, user swaps, attacker sells everything back.
        if (x > 0n) await send(ATTACKER, a.router, swapData(a.weth, a.token, ATTACKER, x, 0n), x);
        const userTx = await send(USER, a.router, swapData(a.weth, a.token, USER, amountIn, min), amountIn);
        const received = await balance(a.token, USER);
        let attackerProfit = 0n;
        if (x > 0n) {
          const tokens = await balance(a.token, ATTACKER);
          const wethBefore = await balance(a.weth, ATTACKER);
          await send(ATTACKER, a.token, iface.encodeFunctionData('approve', [a.router, tokens]));
          await send(ATTACKER, a.router, swapData(a.token, a.weth, ATTACKER, tokens, 0n));
          attackerProfit = (await balance(a.weth, ATTACKER)) - wethBefore - x;
        }
        const lossBps = fair === 0n ? 0n : ((fair - received) * 10_000n) / fair;
        rows.push({
          tradeEth: size,
          slippage: setting.label,
          fairOutTdai: formatUnits(fair, 18),
          minOutTdai: formatUnits(min, 18),
          frontRunEth: formatEther(x),
          userSwapStatus: userTx.status === '0x1' ? 'success' : 'reverted',
          userReceivedTdai: formatUnits(received, 18),
          userLossPercent: (Number(lossBps) / 100).toFixed(2),
          attackerGrossProfitEth: formatEther(attackerProfit),
        });
        await revert(base);
      }
    }

    const meta = {
      generatedAt: new Date().toISOString(),
      command: 'node --experimental-strip-types ../tests/action_tampering/swap_sandwich/eval-swap-sandwich.ts (from source/)',
      chain: 'local Anvil 31337; Uniswap v3 official bytecode (source/fixtures/uniswap)',
      pool: 'WETH/TDAI 0.3%, 1 ETH = 3000 TDAI, 100 WETH + 300,000 TDAI full-range liquidity',
      attacker: `largest front-run that keeps the user's swap from reverting, capital capped at ${formatEther(ATTACKER_CAP_ETH)} ETH; then sells all bought TDAI back`,
      gas: 'ignored in profit figures',
    };
    writeFileSync(new URL('./results/swap-sandwich.json', import.meta.url), `${JSON.stringify({ meta, rows }, null, 2)}\n`);
    const table = [
      '| Trade (ETH) | Slippage | Fair output (TDAI) | Minimum (TDAI) | Attacker front-run (ETH) | User swap | User received (TDAI) | User loss | Attacker gross profit (ETH) |',
      '|---|---|---|---|---|---|---|---|---|',
      ...rows.map(
        (r) =>
          `| ${r.tradeEth} | ${r.slippage} | ${Number(r.fairOutTdai).toFixed(2)} | ${Number(r.minOutTdai).toFixed(2)} | ${Number(r.frontRunEth).toFixed(3)} | ${r.userSwapStatus} | ${Number(r.userReceivedTdai).toFixed(2)} | ${r.userLossPercent}% | ${Number(r.attackerGrossProfitEth).toFixed(5)} |`,
      ),
    ].join('\n');
    const md = [
      '# Swap sandwich: user loss by slippage setting',
      '',
      `Generated by \`${meta.command}\` (${meta.generatedAt}). Raw data: \`swap-sandwich.json\`.`,
      '',
      `- Chain: ${meta.chain}.`,
      `- Pool: ${meta.pool}.`,
      `- Attacker: ${meta.attacker}. This is the worst case for the user; a profit-maximising attacker may buy less.`,
      `- Gas is ignored in the profit figures. "Fair output" is the quote before the attack.`,
      '',
      table,
      '',
    ].join('\n');
    writeFileSync(new URL('./results/swap-sandwich.md', import.meta.url), md);
    console.log(table);
  } finally {
    anvil.kill();
  }
}

await main();
