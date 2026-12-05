import { AbiCoder, dataSlice, id, parseUnits, toUtf8String } from 'ethers';
import type { Address, Hex } from '../wallet/types.js';
import { AccessLayerError } from '../../shared/errors/errors.js';
import { MAX_TOKEN_DECIMALS } from '../permissions/token-registry.js';

/**
 * ERC-20 call encoding and defensive decoding. Everything here is read-only except
 * `encodeTransfer` and `encodeApprove`, which only build call data: nothing in this file signs or sends. Return data comes from an arbitrary
 * contract and is untrusted: every decoder validates length and range, and strings are only
 * returned after `sanitizeUntrustedText`.
 */
const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string): string => id(signature).slice(0, 10);

export const ERC20_SELECTORS = Object.freeze({
  balanceOf: selector('balanceOf(address)'),
  decimals: selector('decimals()'),
  symbol: selector('symbol()'),
  name: selector('name()'),
  allowance: selector('allowance(address,address)'),
  transfer: selector('transfer(address,uint256)'),
  approve: selector('approve(address,uint256)'),
});

/** topic0 of `Transfer(address indexed from, address indexed to, uint256 value)`. */
export const ERC20_TRANSFER_TOPIC = id('Transfer(address,address,uint256)') as Hex;

/** topic0 of `Approval(address indexed owner, address indexed spender, uint256 value)`. */
export const ERC20_APPROVAL_TOPIC = id('Approval(address,address,uint256)') as Hex;

/** Allowances at or above this are "unlimited" (wallets and dapps commonly approve 2^256 - 1). */
export const UNLIMITED_ALLOWANCE_THRESHOLD = 2n ** 255n;

/** Left-pads an address to a 32-byte log topic. */
export const addressTopic = (address: Address): Hex =>
  `0x${address.slice(2).toLowerCase().padStart(64, '0')}` as Hex;

/** Reads the address out of a 32-byte topic; null if the upper 12 bytes are not zero. */
export function topicToAddress(topic: Hex): Address | null {
  if (!/^0x0{24}[0-9a-f]{40}$/i.test(topic)) return null;
  return `0x${topic.slice(26)}` as Address;
}

export const encodeBalanceOf = (owner: Address): Hex =>
  `${ERC20_SELECTORS.balanceOf}${coder.encode(['address'], [owner]).slice(2)}` as Hex;
export const encodeDecimals = (): Hex => ERC20_SELECTORS.decimals as Hex;
export const encodeSymbol = (): Hex => ERC20_SELECTORS.symbol as Hex;
export const encodeName = (): Hex => ERC20_SELECTORS.name as Hex;
export const encodeAllowance = (owner: Address, spender: Address): Hex =>
  `${ERC20_SELECTORS.allowance}${coder.encode(['address', 'address'], [owner, spender]).slice(2)}` as Hex;

/** Call data for `transfer(to, amountRaw)`. `amountRaw` is in the token's smallest unit. */
export const encodeTransfer = (to: Address, amountRaw: bigint): Hex =>
  `${ERC20_SELECTORS.transfer}${coder.encode(['address', 'uint256'], [to, amountRaw]).slice(2)}` as Hex;

/**
 * Call data for `approve(spender, amountRaw)`. The access layer only builds this for an exact
 * amount to the app's trusted Uniswap router; the controller never passes an unlimited amount.
 */
export const encodeApprove = (spender: Address, amountRaw: bigint): Hex =>
  `${ERC20_SELECTORS.approve}${coder.encode(['address', 'uint256'], [spender, amountRaw]).slice(2)}` as Hex;

/**
 * Call data for `approve(spender, 0)`, which removes an allowance (`propose_revoke`). The amount is
 * fixed at zero, so a revoke can never be turned into a grant.
 */
export const encodeRevoke = (spender: Address): Hex =>
  `${ERC20_SELECTORS.approve}${coder.encode(['address', 'uint256'], [spender, 0n]).slice(2)}` as Hex;

/** The largest uint256: an unlimited allowance, and the bound every on-chain amount is checked against. */
export const UINT256_MAX = 2n ** 256n - 1n;

/**
 * Converts a human token amount ("12.5") to the token's smallest unit. Returns null for anything
 * that is not a plain non-negative decimal, has more decimal places than the token, or exceeds
 * uint256. Never rounds: a wrong amount must be refused, not adjusted.
 */
export function parseTokenAmount(text: string, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) return null;
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(text);
  if (!match || (match[2]?.length ?? 0) > decimals) return null;
  const raw = parseUnits(text, decimals);
  return raw > UINT256_MAX ? null : raw;
}

const invalid = (field: string) =>
  new AccessLayerError(
    'TOKEN_CONTRACT_INVALID',
    `The address did not return a valid ERC-20 ${field}. It may not be a token contract; check the token address.`,
  );

/** Decodes a single uint256 word (balanceOf, totalSupply). */
export function decodeUint256(data: Hex, field: string): bigint {
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length < 66) throw invalid(field);
  return BigInt(dataSlice(data, 0, 32));
}

/** Decodes `decimals()`; rejects values outside 0..MAX_TOKEN_DECIMALS. */
export function decodeDecimals(data: Hex): number {
  const value = decodeUint256(data, 'decimals');
  if (value > BigInt(MAX_TOKEN_DECIMALS)) throw invalid('decimals');
  return Number(value);
}

/**
 * Decodes `symbol()` / `name()`: ABI `string`, or the legacy `bytes32` form some old tokens use.
 * Returns null when the contract returned nothing usable. The result is still untrusted text.
 */
export function decodeTokenText(data: Hex): string | null {
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length < 66) return null;
  try {
    const [text] = coder.decode(['string'], data) as unknown as [string];
    return text;
  } catch {
    if (data.length !== 66) return null;
    try {
      return toUtf8String(data).replace(/\0+$/, '');
    } catch {
      return null;
    }
  }
}

/**
 * Makes attacker-controlled contract text safe to show to a model or a user: printable ASCII
 * only (other characters become "?", which also defeats bidi/zero-width tricks) and a hard
 * length cap.
 */
export function sanitizeUntrustedText(text: string, maxLength = 32): string {
  const cleaned = [...text].map((ch) => (/^[\x20-\x7e]$/.test(ch) ? ch : '?')).join('');
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
}
