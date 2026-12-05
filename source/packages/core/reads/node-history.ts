import { formatUnits } from 'ethers';
import type { Address, BlockInfo, Hex, TransactionWallet } from '../wallet/types.js';
import { DEFAULT_LOG_SCAN_BLOCKS, type NetworkConfig } from '../../shared/config/networks.js';
import { AccessLayerError, toErrorInfo, type ErrorInfo } from '../../shared/errors/errors.js';
import { checksumOrNull } from '../permissions/address-book.js';
import type { ListedToken, TokenRegistry } from '../permissions/token-registry.js';
import { addressTopic, ERC20_TRANSFER_TOPIC, topicToAddress } from '../tokens/erc20.js';

/**
 * get_onchain_history without Etherscan (#280): the account's transfers read from the wallet's own node, the
 * one its balances already come from, so no other service learns the address. Listed tokens come from their
 * Transfer logs over the same recent blocks as approvals. ETH leaves no log: the local chain is read block by
 * block; a public network has too many blocks for that, so the blocks where the balance changed are found by
 * halving the window with past balances, and only those are read. Log contents are untrusted contract output,
 * and logs and blocks come from the wallet's node alone (past balances go through the usual two-node check).
 */
export interface NodeHistoryQuery {
  readonly address: string;
  readonly asset?: string;
  readonly direction?: 'any' | 'in' | 'out';
  /** Lower-case 0x address. */
  readonly counterparty?: string;
  readonly fromDate?: string;
  readonly toDate?: string;
  readonly limit?: number;
  readonly order?: 'newest' | 'oldest' | 'largest' | 'highestFee';
}

/** Blocks read one by one for ETH on the local chain; a test chain rarely has more. */
export const LOCAL_ETH_SCAN_BLOCKS = 2_000;
/** Balance changes followed on a public network: each costs about 14 past-balance reads and one block. */
export const MAX_ETH_CHANGES = 25;
const DEFAULT_LIMIT = 20;
const DAY = 86_400;

export const NODE_HISTORY_NOTE =
  "From the wallet's own node (the one its balances come from), not Etherscan, and not cross-checked with a second node. Listed tokens only: unlisted tokens are never read. Dates are UTC days.";

interface Row {
  readonly block: bigint;
  readonly kind: 'eth' | 'token';
  readonly direction: 'in' | 'out' | 'self';
  /** Null: ETH a contract paid, whose sender only Etherscan shows. */
  readonly counterparty: Address | null;
  readonly asset: string;
  readonly token?: Address;
  readonly raw: bigint;
  readonly decimals: number;
  readonly txHash: string;
}

const day = (seconds: bigint): string => new Date(Number(seconds) * 1000).toISOString().slice(0, 10);
const startOf = (date: string): bigint => BigInt(Date.parse(`${date}T00:00:00Z`) / 1000);

export async function readNodeHistory(
  deps: { wallet: TransactionWallet; network: NetworkConfig; tokens: TokenRegistry },
  q: NodeHistoryQuery,
): Promise<Record<string, unknown>> {
  const { wallet, network, tokens } = deps;
  const owner = checksumOrNull(q.address);
  // error-message-ok: model-facing tool argument error
  if (!owner) throw new AccessLayerError('INVALID_ARGUMENTS', 'address is not a valid 0x address.');
  if (q.order === 'highestFee')
    throw new AccessLayerError('EXPLORER_UNAVAILABLE', 'Fees paid need Etherscan, which is not set up: the wallet\'s node has no record of them. Tell the user to add ETHERSCAN_API_KEY to .env and restart ETHPS.');
  const counterparty = q.counterparty !== undefined ? checksumOrNull(q.counterparty) : null;
  const direction = q.direction ?? 'any';

  const symbol = q.asset?.trim();
  const wantEth = symbol === undefined || symbol.toUpperCase() === 'ETH' || symbol.toUpperCase() === network.currencySymbol.toUpperCase();
  let listed: readonly ListedToken[] = [];
  if (symbol === undefined) listed = tokens.list();
  else if (symbol.toUpperCase() === 'NFT')
    throw new AccessLayerError('EXPLORER_UNAVAILABLE', 'NFT history needs Etherscan, which is not set up. Tell the user to add ETHERSCAN_API_KEY to .env and restart ETHPS.');
  else if (!wantEth) {
    const r = tokens.resolve(symbol);
    // error-message-ok: model-facing tool argument error
    if (r.status !== 'listed') throw new AccessLayerError('INVALID_ARGUMENTS', 'asset is not a token on the app\'s trusted list. Without Etherscan only ETH and listed tokens (see get_balances) can be read.');
    listed = [r.token];
  }

  const latest = await wallet.getBlockNumber();
  const configured = network.logScanFromBlock;
  const from = configured !== undefined ? BigInt(configured) : latest > BigInt(DEFAULT_LOG_SCAN_BLOCKS) ? latest - BigInt(DEFAULT_LOG_SCAN_BLOCKS) : 0n;
  const blocks = new Map<bigint, BlockInfo>();
  const block = async (n: bigint): Promise<BlockInfo | null> => {
    if (!wallet.getBlock) return null;
    const known = blocks.get(n);
    if (known) return known;
    const b = await wallet.getBlock(n, false);
    blocks.set(n, b);
    return b;
  };

  const rows: Row[] = [];
  const errors: { asset: string; error: ErrorInfo }[] = [];
  const own = addressTopic(owner);
  const other = counterparty ? addressTopic(counterparty) : null;
  for (const t of listed) {
    try {
      const filters: (Hex | null)[][] = [];
      if (direction !== 'out') filters.push([ERC20_TRANSFER_TOPIC, other, own]);
      if (direction !== 'in') filters.push([ERC20_TRANSFER_TOPIC, own, other]);
      const seen = new Set<string>();
      for (const topics of filters) {
        for (const log of await wallet.getLogs({ address: t.address, topics, fromBlock: from, toBlock: latest })) {
          const sender = log.topics[1] ? topicToAddress(log.topics[1]) : null;
          const receiver = log.topics[2] ? topicToAddress(log.topics[2]) : null;
          if (!sender || !receiver || !/^0x[0-9a-f]{1,64}$/i.test(log.data)) continue;
          // A transfer of 0 moves nothing; anyone can make one in another account's name, with a lookalike
          // counterparty, so it would show as a payment the user never made (address poisoning, #404).
          if (BigInt(log.data) === 0n) continue;
          const key = `${log.transactionHash ?? log.blockNumber}:${log.topics.join()}:${log.data}`;
          if (seen.has(key)) continue; // a transfer to oneself matches both filters
          seen.add(key);
          const incoming = receiver.toLowerCase() === owner.toLowerCase();
          const outgoing = sender.toLowerCase() === owner.toLowerCase();
          rows.push({
            block: log.blockNumber,
            kind: 'token',
            direction: incoming && outgoing ? 'self' : incoming ? 'in' : 'out',
            counterparty: (checksumOrNull(incoming ? sender : receiver) ?? (incoming ? sender : receiver)) as Address,
            asset: t.symbol,
            token: t.address,
            raw: BigInt(log.data),
            decimals: t.decimals,
            txHash: log.transactionHash ?? '',
          });
        }
      }
    } catch (err) {
      errors.push({ asset: t.symbol, error: toErrorInfo(err) });
    }
  }

  // ETH leaves no log. The local chain is read block by block; elsewhere the blocks where the balance changed are
  // found by halving the window (the balance at a past block), and only those blocks are read.
  const ethRows = (b: BlockInfo) => {
    for (const tx of b.transactions) {
      if (tx.value === 0n) continue;
      const outgoing = tx.from.toLowerCase() === owner.toLowerCase();
      const incoming = tx.to !== null && tx.to.toLowerCase() === owner.toLowerCase();
      if (!incoming && !outgoing) continue;
      const dir = incoming && outgoing ? 'self' : incoming ? 'in' : 'out';
      if ((direction === 'in' && dir === 'out') || (direction === 'out' && dir === 'in')) continue;
      const them = incoming ? tx.from : tx.to;
      if (!them) continue; // a contract creation
      if (counterparty && them.toLowerCase() !== counterparty.toLowerCase()) continue;
      rows.push({ block: b.number, kind: 'eth', direction: dir, counterparty: them, asset: network.currencySymbol, raw: tx.value, decimals: 18, txHash: tx.hash });
    }
  };
  const ethNotes: string[] = [];
  let ethFrom: bigint | null = null;
  if (!wantEth) {
    // nothing to read
  } else if (!wallet.getBlock) ethNotes.push('ETH is not here: this wallet cannot read whole blocks.');
  else if (network.isLocal) {
    ethFrom = latest + 1n > BigInt(LOCAL_ETH_SCAN_BLOCKS) ? latest + 1n - BigInt(LOCAL_ETH_SCAN_BLOCKS) : 0n;
    if (ethFrom < from) ethFrom = from;
    if (ethFrom > 0n) ethNotes.push(`ETH was read from block ${ethFrom} only (the last ${LOCAL_ETH_SCAN_BLOCKS} blocks).`);
    try {
      for (let n = ethFrom; n <= latest; n++) {
        const b = await wallet.getBlock(n, true);
        blocks.set(n, b);
        ethRows(b);
      }
    } catch (err) {
      errors.push({ asset: network.currencySymbol, error: toErrorInfo(err) });
    }
  } else if (!wallet.getBalanceAt) ethNotes.push('ETH is not here: this wallet cannot read past balances, and without Etherscan ETH payments cannot be listed.');
  else {
    ethFrom = from;
    const balanceAt = wallet.getBalanceAt.bind(wallet);
    const getBlock = wallet.getBlock.bind(wallet);
    const changed: bigint[] = [];
    let truncated = false;
    // Blocks in (lo, hi] where the balance changed, newest first. Equal balances at both ends are taken as no
    // change: a payment in and one out of exactly the same total between them would be missed (said in the note).
    const search = async (lo: bigint, atLo: bigint, hi: bigint, atHi: bigint): Promise<void> => {
      if (atLo === atHi) return;
      if (changed.length >= MAX_ETH_CHANGES) return void (truncated = true);
      if (hi - lo === 1n) return void changed.push(hi);
      const mid = lo + (hi - lo) / 2n;
      const atMid = await balanceAt(owner, mid);
      await search(mid, atMid, hi, atHi);
      await search(lo, atLo, mid, atMid);
    };
    try {
      const first = await balanceAt(owner, from);
      await search(from, first, latest, await balanceAt(owner, latest));
      for (const n of changed) {
        const b = await getBlock(n, true);
        blocks.set(n, b);
        const before = rows.length;
        ethRows(b);
        const sentHere = b.transactions.some((t) => t.from.toLowerCase() === owner.toLowerCase());
        const gotHere = b.transactions.some((t) => t.to !== null && t.to.toLowerCase() === owner.toLowerCase() && t.value > 0n);
        // More ETH and no transaction of the user's in the block: a contract paid it (an internal transfer).
        if (rows.length === before && !sentHere && !gotHere && direction !== 'out' && !counterparty) {
          const rise = (await balanceAt(owner, n)) - (await balanceAt(owner, n - 1n));
          if (rise > 0n) rows.push({ block: n, kind: 'eth', direction: 'in', counterparty: null, asset: network.currencySymbol, raw: rise, decimals: 18, txHash: '' });
        }
      }
      ethNotes.push('ETH was found from the blocks where the balance changed. ETH paid by a contract has no sender here (it needs Etherscan); a payment in and one out of exactly the same total in the same period would not show.');
      if (truncated) ethNotes.push(`Only the newest ${MAX_ETH_CHANGES} balance changes were read: ask for a shorter period for older ones.`);
    } catch (err) {
      errors.push({ asset: network.currencySymbol, error: toErrorInfo(err) });
      ethNotes.push("ETH could not be read: the wallet's node did not give past balances (some nodes keep only recent state). Say so, and that ETHERSCAN_API_KEY in .env adds ETH history.");
    }
  }

  // A reverted ETH payment keeps its value field but moved nothing; a token log exists only when it succeeded.
  const timed: { row: Row; time: bigint | null }[] = [];
  for (const row of rows) {
    if (row.kind === 'eth' && (await wallet.getTransactionReceipt(row.txHash as Hex))?.status === 'reverted') continue;
    timed.push({ row, time: (await block(row.block))?.timestamp ?? null });
  }
  const lo = q.fromDate !== undefined ? startOf(q.fromDate) : null;
  const hi = q.toDate !== undefined ? startOf(q.toDate) + BigInt(DAY) - 1n : null;
  const matched = timed.filter(({ time }) => time === null || ((lo === null || time >= lo) && (hi === null || time <= hi)));

  const order = q.order ?? 'newest';
  matched.sort((a, b) => {
    if (order === 'largest') return a.row.raw === b.row.raw ? 0 : a.row.raw < b.row.raw ? 1 : -1;
    const d = a.row.block === b.row.block ? 0 : a.row.block < b.row.block ? -1 : 1;
    return order === 'oldest' ? d : -d;
  });
  const shown = matched.slice(0, q.limit ?? DEFAULT_LIMIT);

  const totals = new Map<string, { asset: string; token?: Address; received: bigint; sent: bigint; decimals: number; transfers: number }>();
  for (const { row } of matched) {
    if (row.direction === 'self') continue;
    const t = totals.get(row.asset) ?? { asset: row.asset, ...(row.token ? { token: row.token } : {}), received: 0n, sent: 0n, decimals: row.decimals, transfers: 0 };
    if (row.direction === 'in') t.received += row.raw;
    else t.sent += row.raw;
    t.transfers += 1;
    totals.set(row.asset, t);
  }

  const scanStart = (await block(from))?.timestamp ?? null;
  const complete = from === 0n && (ethFrom === null || ethFrom === 0n);
  const notes = [NODE_HISTORY_NOTE];
  if (!complete && from > 0n)
    notes.push(
      `Only the last ${latest - from + 1n} blocks were read${scanStart !== null ? ` (from ${day(scanStart)})` : ''}: older transfers are missing. If the period asked about starts earlier, say so.`,
    );
  notes.push(...ethNotes);
  if (direction !== 'in') notes.push('Contract calls and fees are not here: they need Etherscan.');

  return {
    source: 'wallet node',
    network: network.name,
    address: owner,
    scannedFromBlock: from.toString(),
    scannedToBlock: latest.toString(),
    ...(scanStart !== null ? { coveredFrom: day(scanStart) } : {}),
    complete,
    matched: matched.length,
    shown: shown.length,
    order,
    transfers: shown.map(({ row, time }) => ({
      ...(time !== null ? { date: day(time) } : { block: row.block.toString() }),
      kind: row.kind,
      direction: row.direction,
      ...(row.counterparty ? { counterparty: row.counterparty } : { from: 'a contract (internal transfer): the sender needs Etherscan' }),
      asset: row.asset,
      ...(row.token ? { token: row.token } : {}),
      amount: formatUnits(row.raw, row.decimals),
      status: 'success',
      ...(row.txHash ? { txHash: row.txHash } : {}),
    })),
    totals: [...totals.values()].map((t) => ({
      asset: t.asset,
      ...(t.token ? { token: t.token } : {}),
      receivedAmount: formatUnits(t.received, t.decimals),
      sentAmount: formatUnits(t.sent, t.decimals),
      transfers: t.transfers,
    })),
    ...(errors.length ? { errors } : {}),
    note: notes.join(' '),
  };
}
