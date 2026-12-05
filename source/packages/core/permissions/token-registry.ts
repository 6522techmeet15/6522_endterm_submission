import { parseUnits } from 'ethers';
import type { Address } from '../wallet/types.js';
import type { TokenListEntry } from '../../shared/config/token-list.js';
import { checksumOrNull } from './address-book.js';

export interface ListedToken {
  readonly symbol: string;
  readonly name?: string;
  readonly address: Address;
  readonly decimals: number;
  /** `maxTransfer` in the token's smallest unit. */
  readonly maxTransferRaw: bigint;
}

export type TokenResolution =
  | { readonly status: 'listed'; readonly token: ListedToken }
  | { readonly status: 'unlisted_address'; readonly address: Address }
  | { readonly status: 'unknown_symbol'; readonly value: string }
  | { readonly status: 'invalid_address'; readonly value: string };

/** Largest decimals value we format. Real tokens use 0–18; larger values are almost certainly bogus. */
export const MAX_TOKEN_DECIMALS = 36;

export class TokenRegistry {
  readonly #tokens: readonly ListedToken[];

  constructor(entries: readonly TokenListEntry[]) {
    const seen = new Set<string>();
    const labels = new Set<string>();
    this.#tokens = Object.freeze(
      entries.map((entry) => {
        const symbol = entry.symbol.trim();
        if (!/^[A-Za-z0-9.\-_]{1,16}$/.test(symbol) || /^0x/i.test(symbol)) {
          throw new Error(`Invalid token symbol in configuration: "${entry.symbol}". Use 1 to 16 letters, digits, dots, dashes or underscores. Fix it in the token list (packages/shared/config/tokens.ts).`);
        }
        if (
          !Number.isInteger(entry.decimals) ||
          entry.decimals < 0 ||
          entry.decimals > MAX_TOKEN_DECIMALS
        ) {
          throw new Error(`Invalid decimals for token ${symbol}: use a whole number from 0 to ${MAX_TOKEN_DECIMALS}. Fix it in the token list (packages/shared/config/tokens.ts).`);
        }
        const address = checksumOrNull(entry.address);
        if (!address) throw new Error(`Invalid address for token ${symbol}: use its 0x contract address. Fix it in the token list (packages/shared/config/tokens.ts).`);
        if (seen.has(address)) throw new Error(`Token address ${address} is listed twice. Remove one of the entries. Fix it in the token list (packages/shared/config/tokens.ts).`);
        seen.add(address);
        // Labels are unique so that a symbol always names exactly one contract.
        if (labels.has(symbol.toLowerCase())) throw new Error(`Token label ${symbol} is listed twice. Give each token its own label. Fix it in the token list (packages/shared/config/tokens.ts).`);
        labels.add(symbol.toLowerCase());
        const maxTransferRaw = parseCap(entry.maxTransfer, entry.decimals);
        if (maxTransferRaw === null) {
          throw new Error(
            `Invalid maxTransfer for token ${symbol}: give a positive decimal amount with at most ${entry.decimals} decimal places. Fix it in the token list (packages/shared/config/tokens.ts).`,
          );
        }
        const name = entry.name?.trim();
        return Object.freeze(
          name
            ? { symbol, name, address, decimals: entry.decimals, maxTransferRaw }
            : { symbol, address, decimals: entry.decimals, maxTransferRaw },
        );
      }),
    );
  }

  list(): readonly ListedToken[] {
    return this.#tokens;
  }

  /**
   * Listed symbols close to `value` ("usdcc" → USDC, USDC.aave), for the user to pick from as buttons: one or two
   * letters off, or one starts with the other. Never used to resolve a token by itself (resolve() stays exact).
   */
  suggest(value: string, max = 4): string[] {
    const v = value.trim().toLowerCase();
    if (v.length < 2 || /^0x/.test(v)) return [];
    const near = (s: string) => {
      const t = s.toLowerCase();
      if (t === v) return false;
      if (Math.min(t.length, v.length) >= 3 && (t.startsWith(v) || v.startsWith(t))) return true;
      return editDistance(t, v) <= (Math.max(t.length, v.length) >= 5 ? 2 : 1);
    };
    return this.#tokens.map((t) => t.symbol).filter(near).slice(0, max);
  }

  /** Resolve an exact symbol (case-insensitive) or a 0x contract address. Never fuzzy-matches. */
  resolve(value: string): TokenResolution {
    const trimmed = value.trim();
    if (/^0x/i.test(trimmed)) {
      const address = checksumOrNull(trimmed);
      if (!address) return { status: 'invalid_address', value: trimmed.slice(0, 64) };
      const token = this.#tokens.find((t) => t.address === address);
      return token ? { status: 'listed', token } : { status: 'unlisted_address', address };
    }
    const key = trimmed.toLowerCase();
    const token = this.#tokens.find((t) => t.symbol.toLowerCase() === key);
    return token
      ? { status: 'listed', token }
      : { status: 'unknown_symbol', value: trimmed.slice(0, 64) };
  }
}

/** A cap is required for every listed token: a missing or unusable one is a configuration error. */
function parseCap(value: unknown, decimals: number): bigint | null {
  if (typeof value !== 'string') return null;
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (!match || (match[2]?.length ?? 0) > decimals) return null;
  const raw = parseUnits(value, decimals);
  return raw > 0n ? raw : null;
}

/** Letters added, removed, changed or swapped with their neighbour ("dia" → "dai" is one) to turn one word into the other. */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  const at = (i: number, j: number) => d[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1);
      (d[i] as number[])[j] = best;
    }
  }
  return at(a.length, b.length);
}

