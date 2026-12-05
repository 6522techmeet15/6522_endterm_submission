import { AccessLayerError } from "../../../shared/errors/errors.js";

/**
 * The one request format every wallet this app talks to reads, and the check that each request
 * follows it before it leaves the page.
 *
 * What the wallets have in common (MetaMask, Rabby, Coinbase Wallet, Brave, Rainbow, OKX, Phantom,
 * Trust, Zerion, Frame in the browser; any WalletConnect v2 wallet on a phone):
 * - Transport: EIP-1193 `request({ method, params })`, found through EIP-6963 (or WalletConnect's
 *   `eip155` namespace, which carries the same JSON-RPC methods).
 * - Encoding: EIP-1474 JSON-RPC values. A QUANTITY is "0x" + lower-case hex without leading zeros
 *   ("0x0" for zero); DATA is "0x" + an even number of hex digits; an address is 20 bytes of DATA.
 *   Lower case is what every wallet parses: some refuse mixed-case checksums in params.
 * - Chains: EIP-155 chain ids, named in CAIP-2 form (`eip155:11155111`) where a chain is shown.
 * - Payments and contract calls: `eth_sendTransaction` with only { from, to, value, data, chainId,
 *   gas }. Fees are left to the wallet (each one prices them, and several refuse a request that sets
 *   both legacy and EIP-1559 fee fields), and no nonce (the wallet keeps its own count).
 * - Several calls at once: EIP-5792 `wallet_sendCalls` version "2.0.0", only where the wallet says
 *   so in `wallet_getCapabilities` (`atomic`). Calls carry { to, value, data? }: an empty `data`
 *   is left out, as some wallets refuse "0x" there.
 * - Signing an order: EIP-712 `eth_signTypedData_v4` with the typed data as a JSON string, whose
 *   domain names the chain the wallet is on.
 * Anything outside these (ERC-7715 permissions, EIP-7702 upgrades through MetaMask's batch) is a
 * single wallet's feature and is gated by what that wallet is, never sent to the others.
 */

const ADDRESS = /^0x[0-9a-f]{40}$/;
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;
const DATA = /^0x([0-9a-f]{2})*$/;
/** Chain ids wallets keep as JavaScript numbers. */
const MAX_CHAIN_ID = 2n ** 53n - 1n;
/** EIP-5792 batches this app sends: at most 10 calls (MetaMask's limit, and the app's). */
export const MAX_STANDARD_CALLS = 10;
/** Typed data larger than this is not an order this app signs. */
const MAX_TYPED_DATA_BYTES = 16_384;

const malformed = (what: string) =>
  new AccessLayerError(
    "INVALID_ARGUMENTS",
    `ETHPS made a wallet request that does not follow the standard format (${what}), so nothing was sent to your wallet. Reload the page and try again; if it keeps happening, report it.`,
  );

function address(value: unknown, field: string): string {
  const v = typeof value === "string" ? value.toLowerCase() : "";
  if (!ADDRESS.test(v)) throw malformed(`${field} is not an address`);
  return v;
}

function quantity(value: unknown, field: string): string {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) n = BigInt(value);
  else throw malformed(`${field} is not a number`);
  if (n < 0n) throw malformed(`${field} is negative`);
  const out = `0x${n.toString(16)}`;
  if (!QUANTITY.test(out)) throw malformed(`${field} is not a number`);
  return out;
}

function data(value: unknown, field: string): string {
  const v = typeof value === "string" ? value.toLowerCase() : "";
  if (!DATA.test(v)) throw malformed(`${field} is not hex data`);
  return v;
}

function chainId(value: unknown): string {
  const q = quantity(typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value, "chainId");
  if (BigInt(q) === 0n || BigInt(q) > MAX_CHAIN_ID) throw malformed("chainId is out of range");
  return q;
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw malformed(`${what} has fields wallets do not all read: ${extra.join(", ")}`);
}

const asObject = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed(`${what} is not an object`);
  return value as Record<string, unknown>;
};

/** The CAIP-2 name of an EVM chain, e.g. `eip155:11155111`. */
export function caip2(chain: number): string {
  return `eip155:${BigInt(chainId(chain))}`;
}

/** `eth_sendTransaction` params: checked and written the one way every wallet reads. */
export function normalizeTransactionRequest(raw: unknown): Record<string, string> {
  const tx = asObject(raw, "the transaction");
  onlyKeys(tx, ["from", "to", "value", "data", "chainId", "gas"], "the transaction");
  const out: Record<string, string> = {
    from: address(tx.from, "from"),
    to: address(tx.to, "to"),
    value: quantity(tx.value ?? 0n, "value"),
    data: data(tx.data ?? "0x", "data"),
    chainId: chainId(tx.chainId),
  };
  if (tx.gas !== undefined) {
    out.gas = quantity(tx.gas, "gas");
    if (BigInt(out.gas) === 0n) throw malformed("gas is 0");
  }
  return out;
}

/** EIP-5792 `wallet_sendCalls` params (version 2.0.0, all or nothing). */
export function normalizeCallsRequest(raw: unknown): Record<string, unknown> {
  const req = asObject(raw, "the batch");
  onlyKeys(req, ["version", "from", "chainId", "atomicRequired", "calls"], "the batch");
  if (req.version !== "2.0.0") throw malformed("the batch is not EIP-5792 version 2.0.0");
  if (req.atomicRequired !== true) throw malformed("the batch is not all or nothing");
  if (!Array.isArray(req.calls) || req.calls.length === 0 || req.calls.length > MAX_STANDARD_CALLS) {
    throw malformed(`the batch must have 1 to ${MAX_STANDARD_CALLS} calls`);
  }
  const calls = req.calls.map((c: unknown, i: number) => {
    const call = asObject(c, `call ${i + 1}`);
    onlyKeys(call, ["to", "value", "data"], `call ${i + 1}`);
    const d = data(call.data ?? "0x", `call ${i + 1} data`);
    return { to: address(call.to, `call ${i + 1} to`), value: quantity(call.value ?? 0n, `call ${i + 1} value`), ...(d !== "0x" ? { data: d } : {}) };
  });
  return { version: "2.0.0", from: address(req.from, "from"), chainId: chainId(req.chainId), atomicRequired: true, calls };
}

/**
 * EIP-712 typed data for `eth_signTypedData_v4`, as the JSON string wallets take. Its domain must
 * name `expectedChainId`, so a wallet never shows (or signs) an order for another chain.
 */
export function normalizeTypedData(raw: unknown, expectedChainId: number): string {
  const td = asObject(raw, "the typed data");
  onlyKeys(td, ["types", "primaryType", "domain", "message"], "the typed data");
  const types = asObject(td.types, "types");
  if (!Array.isArray(types.EIP712Domain)) throw malformed("types has no EIP712Domain");
  if (typeof td.primaryType !== "string" || !Array.isArray(types[td.primaryType])) throw malformed("primaryType is not one of the types");
  const domain = asObject(td.domain, "domain");
  asObject(td.message, "message");
  const chain = domain.chainId;
  const domainChain = typeof chain === "number" || typeof chain === "bigint" ? BigInt(chain) : typeof chain === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(chain) ? BigInt(chain) : null;
  if (domainChain !== BigInt(expectedChainId)) throw malformed("the typed data is for another chain");
  const json = JSON.stringify(td, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  if (json.length > MAX_TYPED_DATA_BYTES) throw malformed("the typed data is too large");
  return json;
}
