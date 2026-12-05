/**
 * ERC-7715 permissions for the MetaMask automations (M1-M7): periodic, stream and allowance
 * permissions for ETH and ERC-20 tokens.
 *
 * - `buildExecutionPermissionRequest` writes the request in @metamask/smart-accounts-kit 2.0.0's wire
 *   format (`permissionRequestToRpc`). We send it ourselves, like advanced-permissions.ts, because the
 *   kit's actions report every call to MetaMask's analytics endpoint.
 * - `readGrantedPermission` reads what MetaMask granted from the signed delegation's caveats (the rules
 *   the contracts enforce), never from MetaMask's own description of it.
 *
 * MetaMask shows its own screen for every request; nothing here signs, sends a transaction or holds a
 * key. Security review deferred (2026-11-22): only the agent spend limit (M3) is checked with
 * `verifyGrant` (packages/core/permissions/grant.ts); see `toGrantRequest`.
 */
import { getAddress, isAddress } from "viem";
import type { Address, Hex } from "../wallet/types.js";
import { parsePermissionResponse, parseSupported, type Eip1193Like } from "../../adapters/wallets/metamask/advanced-permissions.js";
import type { DelegationFrameworkConfig, EnforcerName } from "../../shared/config/delegation.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import {
  decodeAddresses,
  decodeAllowedCalldata,
  decodeErc20Period,
  decodeNativePeriod,
  decodeTimestamp,
  type DecodedCaveat,
  type GrantRequest,
  type GrantResponse,
} from "../permissions/grant.js";
import type { TokenRegistry } from "../permissions/token-registry.js";
import type { AutomationAsset, ExecutionPermissionType, GrantedPermissionInfo, PermissionSpec } from "./types.js";
import { UINT256_MAX } from "../tokens/erc20.js";

/**
 * Stream enforcers of MetaMask's Delegation Framework v1.3.0, from the deployment table of
 * @metamask/smart-accounts-kit 2.0.0 (`getSmartAccountsEnvironment`; the same address on every chain).
 * NOT code-hash pinned: packages/shared/config/delegation.ts does not list them yet. The app only reads
 * their terms to show a permission; it never redeems through them on that basis.
 * The allowance enforcers (NativeTokenTransferAmountEnforcer, ERC20TransferAmountEnforcer) are pinned there.
 */
export const UNPINNED_ENFORCERS = Object.freeze({
  NativeTokenStreamingEnforcer: "0xD10b97905a320b13a0608f7E9cC506b56747df19",
  ERC20StreamingEnforcer: "0x56c97aE02f233B29fa03502Ecc0457266d9be00e",
} as const);

export type UnpinnedEnforcerName = keyof typeof UNPINNED_ENFORCERS;

/** ETH as a permission asset. */
export const NATIVE_ASSET: Extract<AutomationAsset, { kind: "native" }> = Object.freeze({ kind: "native", symbol: "ETH", decimals: 18 });

/** Symbol shown for a granted token that is not on the app's trusted list (its amounts stay in the smallest unit). */
export const UNLISTED_TOKEN_SYMBOL = "unlisted token";

/** Shortest period MetaMask is asked for (matches validateGrantRequest). */
export const MIN_PERIOD_SECONDS = 3600;

/** Latest time the kit's term encoders accept (31 Dec 9999), in unix seconds. */
const MAX_TIMESTAMP = 253_402_300_799;
const ZERO_ADDRESS = /^0x0{40}$/i;

/** How long `supportedPermissionTypes` waits for MetaMask. */
const SUPPORT_TIMEOUT_MS = 10_000;
const TIMED_OUT = Symbol("timed out");

const UNREADABLE_PERMISSION_MESSAGE =
  "MetaMask answered, but the app could not read the permission in its answer, so the app will not use it. Open MetaMask's permissions page and remove the permission if it is listed there, then update MetaMask and try again.";
const NOT_PERIODIC_MESSAGE =
  "Only a permission with a set amount per period can be used for automatic payments. Ask for a recurring limit instead.";

/* ---------------------------------------------------------------- requests (wire format) */

/** The ERC-7715 permission type for a spec, e.g. "erc20-token-stream". */
export function permissionTypeOf(spec: PermissionSpec): ExecutionPermissionType {
  const asset = spec.asset.kind === "native" ? "native" : "erc20";
  return `${asset}-token-${spec.kind}`;
}

/**
 * Problems with a spec in plain words ([] when it is fine). `nowSeconds` is the current unix time:
 * a permission that has already ended is refused.
 */
export function validatePermissionSpec(spec: PermissionSpec, nowSeconds: number): string[] {
  const problems = shapeProblems(spec);
  const add = (message: string) => {
    if (!problems.includes(message)) problems.push(message);
  };
  switch (spec.kind) {
    case "periodic":
      if (spec.periodAmount === 0n) add("The amount per period must be more than zero. Ask again with a larger amount.");
      if (Number.isSafeInteger(spec.periodSeconds) && spec.periodSeconds < MIN_PERIOD_SECONDS) add("The period must be at least one hour. Ask again with a longer period.");
      break;
    case "stream":
      if (spec.maxAmount === 0n) add("The total amount must be more than zero. Ask again with a larger amount.");
      if (isUint256(spec.maxAmount) && isUint256(spec.initialAmount) && spec.maxAmount < spec.initialAmount) {
        add("The amount paid at the start is more than the total. Ask again with a smaller first payment or a larger total.");
      }
      if (spec.amountPerSecond === 0n) add("The amount paid each second would be zero. Ask again with a larger total or a shorter time.");
      break;
    case "allowance":
      if (spec.allowanceAmount === 0n) add("The total amount must be more than zero. Ask again with a larger amount.");
      break;
  }
  if (isTime(spec.startTime) && isTime(spec.expiry)) {
    if (spec.expiry <= spec.startTime) add("The end date must be after the start date. Ask again with a later end date.");
    if (spec.expiry <= nowSeconds) add("The end date has already passed. Ask again with an end date in the future.");
  }
  if (spec.asset.kind === "erc20" && spec.payees.length > 1) {
    add("A token permission can name only one recipient (a MetaMask limit). Ask for one permission per recipient.");
  }
  const seen = new Set<string>();
  for (const payee of spec.payees) {
    if (typeof payee !== "string") continue;
    if (ZERO_ADDRESS.test(payee)) add("A recipient is the zero address, which nobody owns, so anything sent there is lost. Check it, then ask again.");
    const key = payee.toLowerCase();
    if (seen.has(key)) add("A recipient is listed twice. Remove the copy, then ask again.");
    seen.add(key);
  }
  return problems;
}

/**
 * params[0] of `wallet_requestExecutionPermissions`, exactly as @metamask/smart-accounts-kit 2.0.0
 * writes it: amounts as lower-case 0x hex, times as numbers, an expiry rule, and a payee rule
 * (checksummed addresses) when the spec names recipients. Periodic requests are identical to
 * `buildPermissionRequest` in advanced-permissions.ts (the format checked against MetaMask on Sepolia).
 * `from` is sent only when the spec names the account. Throws AccessLayerError INVALID_ARGUMENTS for a
 * value MetaMask could not read (run validatePermissionSpec first for the full list).
 */
export function buildExecutionPermissionRequest(spec: PermissionSpec): Record<string, unknown> {
  const problems = shapeProblems(spec);
  if (problems.length > 0) throw new AccessLayerError("INVALID_ARGUMENTS", problems[0]!, problems);
  const token = spec.asset.kind === "erc20" ? { tokenAddress: spec.asset.token } : {};
  const justification = spec.justification ? { justification: spec.justification } : {};
  let data: Record<string, unknown>;
  switch (spec.kind) {
    case "periodic":
      data = { ...token, periodAmount: toHex(spec.periodAmount), periodDuration: spec.periodSeconds, startTime: spec.startTime, ...justification };
      break;
    case "stream":
      data = {
        ...token,
        amountPerSecond: toHex(spec.amountPerSecond),
        initialAmount: toHex(spec.initialAmount),
        maxAmount: toHex(spec.maxAmount),
        startTime: spec.startTime,
        ...justification,
      };
      break;
    case "allowance":
      data = { ...token, allowanceAmount: toHex(spec.allowanceAmount), startTime: spec.startTime, ...justification };
      break;
  }
  const rules: Record<string, unknown>[] = [{ type: "expiry", data: { timestamp: spec.expiry } }];
  if (spec.payees.length > 0) rules.push({ type: "payee", data: { addresses: spec.payees.map((p) => getAddress(p)) } });
  return {
    chainId: toHex(BigInt(spec.chainId)),
    ...(spec.account !== undefined ? { from: spec.account } : {}),
    to: spec.delegate,
    permission: { type: permissionTypeOf(spec), data, isAdjustmentAllowed: false },
    rules,
  };
}

/**
 * Opens MetaMask's permission screen for one permission. A decline throws the provider's own error
 * (map it with fromProviderError); an answer the app cannot read throws AccessLayerError RPC_ERROR.
 * The response is untrusted: read it with `readGrantedPermission` (and `verifyGrant` for M3).
 */
export async function requestExecutionPermission(provider: Eip1193Like, spec: PermissionSpec): Promise<{ raw: unknown; response: GrantResponse }> {
  const params = [buildExecutionPermissionRequest(spec)];
  const raw = await provider.request({ method: "wallet_requestExecutionPermissions", params });
  if (!Array.isArray(raw) || raw.length !== 1) throw new AccessLayerError("RPC_ERROR", UNREADABLE_PERMISSION_MESSAGE);
  try {
    return { raw, response: parsePermissionResponse(raw[0]) };
  } catch {
    throw new AccessLayerError("RPC_ERROR", UNREADABLE_PERMISSION_MESSAGE);
  }
}

/**
 * Permission types (and the rule types of each) MetaMask offers on `chainId`, from
 * `wallet_getSupportedExecutionPermissions`. Never throws: `answered` is false when MetaMask did not
 * answer, failed, answered something unreadable, or took longer than `timeoutMs` (default 10 s).
 * Names that are not plain type names are dropped (the list reaches the model).
 */
export async function supportedPermissionTypes(
  provider: Eip1193Like,
  chainId: number,
  opts: { readonly timeoutMs?: number } = {},
): Promise<{ types: readonly string[]; ruleTypes: Readonly<Record<string, readonly string[]>>; answered: boolean }> {
  let raw: unknown;
  try {
    raw = await withTimeout(provider.request({ method: "wallet_getSupportedExecutionPermissions", params: [] }), opts.timeoutMs ?? SUPPORT_TIMEOUT_MS);
  } catch {
    return notAnswered();
  }
  let parsed: ReturnType<typeof parseSupported>;
  try {
    parsed = parseSupported(raw);
  } catch {
    return notAnswered();
  }
  const types: string[] = [];
  const ruleTypes: Record<string, readonly string[]> = {};
  for (const [type, info] of Object.entries(parsed)) {
    if (!TYPE_NAME.test(type) || !info.chainIds.includes(chainId)) continue;
    types.push(type);
    ruleTypes[type] = Object.freeze(info.ruleTypes.filter((r) => TYPE_NAME.test(r)));
  }
  return Object.freeze({ types: Object.freeze(types), ruleTypes: Object.freeze(ruleTypes), answered: true });
}

/** A plain permission or rule type name, e.g. "native-token-periodic" or "payee". */
const TYPE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function notAnswered(): { types: readonly string[]; ruleTypes: Readonly<Record<string, readonly string[]>>; answered: boolean } {
  return Object.freeze({ types: Object.freeze([]), ruleTypes: Object.freeze({}), answered: false });
}

/**
 * The GrantRequest `verifyGrant` checks a granted agent spend limit (M3) against. Periodic specs only:
 * `verifyGrant` reads periodic permissions alone. `account` is the connected account (the delegator).
 */
export function toGrantRequest(spec: PermissionSpec, account: Address): GrantRequest {
  if (spec.kind !== "periodic") throw new AccessLayerError("UNSUPPORTED_ACTION", NOT_PERIODIC_MESSAGE);
  return {
    chainId: spec.chainId,
    account,
    sessionAccount: spec.delegate,
    asset: spec.asset.kind === "native" ? { kind: "native" } : { kind: "erc20", token: spec.asset.token },
    periodAmount: spec.periodAmount,
    periodSeconds: spec.periodSeconds,
    startTime: spec.startTime,
    expiry: spec.expiry,
    payees: [...spec.payees],
  };
}

/* ---------------------------------------------------------------- reading a grant */

type ReadEnforcer = EnforcerName | UnpinnedEnforcerName;

/** What the amount rule says. `token` null: ETH. */
type AmountRule =
  | { readonly kind: "periodic"; readonly token: Address | null; readonly amount: bigint; readonly periodSeconds: number; readonly startTime: number }
  | { readonly kind: "stream"; readonly token: Address | null; readonly amount: bigint; readonly amountPerSecond: bigint; readonly startTime: number }
  | { readonly kind: "allowance"; readonly token: Address | null; readonly amount: bigint };

/** Amount rules, in the order they decide what a permission is. The first readable one wins. */
const AMOUNT_RULES: readonly ReadEnforcer[] = [
  "NativeTokenPeriodTransferEnforcer",
  "ERC20PeriodTransferEnforcer",
  "NativeTokenStreamingEnforcer",
  "ERC20StreamingEnforcer",
  "NativeTokenTransferAmountEnforcer",
  "ERC20TransferAmountEnforcer",
];

/**
 * Reads a permission MetaMask granted into what the app shows: kind, asset, amounts, dates and
 * recipients, from the leaf delegation's caveats. Enforcers are named by address: the pinned ones in
 * `fw` (packages/shared/config/delegation.ts) and UNPINNED_ENFORCERS. Recipients are read as
 * verifyGrant reads them: AllowedTargetsEnforcer for ETH, AllowedCalldataEnforcer (the `to` argument
 * of transfer, byte 4) for a token. Never throws: a rule it cannot read (unknown enforcer, terms it
 * cannot decode, a second amount or recipient rule, any rule of another delegation in a chain) is
 * listed in `unreadRules` by enforcer address.
 */
export function readGrantedPermission(res: GrantResponse, fw: DelegationFrameworkConfig, tokens: TokenRegistry): GrantedPermissionInfo {
  const unread: string[] = [];
  const leaf = res.delegations[0];
  const root = res.delegations[res.delegations.length - 1];
  for (const d of res.delegations.slice(1)) for (const c of d.caveats) unread.push(c.enforcer);

  const rules: { readonly name: ReadEnforcer; readonly caveat: DecodedCaveat }[] = [];
  for (const caveat of leaf?.caveats ?? []) {
    const name = enforcerNameOf(caveat.enforcer, fw);
    if (name) rules.push({ name, caveat });
    else unread.push(caveat.enforcer);
  }
  const named = (name: ReadEnforcer) => rules.filter((r) => r.name === name);

  // What it is: the first readable amount rule. Any other amount rule is not shown, so it counts as unread.
  let amountRule: AmountRule | null = null;
  const amountRules = rules.filter((r) => AMOUNT_RULES.includes(r.name)).sort((a, b) => AMOUNT_RULES.indexOf(a.name) - AMOUNT_RULES.indexOf(b.name));
  for (const r of amountRules) {
    const read: AmountRule | null = amountRule ? null : readAmountRule(r.name, r.caveat.terms);
    if (read) amountRule = read;
    else unread.push(r.caveat.enforcer);
  }
  const asset: AutomationAsset | { readonly kind: "unknown" } = !amountRule
    ? { kind: "unknown" }
    : amountRule.token === null
      ? NATIVE_ASSET
      : erc20Asset(amountRule.token, tokens);

  // When: every time window applies, so the latest start and the earliest end hold.
  let after = 0;
  let before = 0;
  for (const r of named("TimestampEnforcer")) {
    const window = safely(() => decodeTimestamp(r.caveat.terms));
    if (!window) {
      unread.push(r.caveat.enforcer);
      continue;
    }
    after = Math.max(after, window.after);
    if (window.before > 0) before = before === 0 ? window.before : Math.min(before, window.before);
  }
  let startTime: number | null = amountRule && amountRule.kind !== "allowance" ? amountRule.startTime : null;
  if (after > 0 && (startTime === null || after > startTime)) startTime = after;

  // Who may be paid. Empty: any recipient.
  let payees: Address[] = [];
  const targets = named("AllowedTargetsEnforcer");
  const calldata = named("AllowedCalldataEnforcer");
  if (asset.kind === "native") {
    for (const r of targets) {
      const list = payees.length === 0 ? safely(() => decodeAddresses(r.caveat.terms)) : null;
      if (list) payees = dedupe(list);
      else unread.push(r.caveat.enforcer);
    }
    for (const r of calldata) unread.push(r.caveat.enforcer);
  } else if (asset.kind === "erc20") {
    // A target rule on a token permission names the token contract: it only narrows.
    for (const r of calldata) {
      const payee = payees.length === 0 ? payeeOfTransferRule(r.caveat.terms) : null;
      if (payee) payees = [payee];
      else unread.push(r.caveat.enforcer);
    }
  } else {
    for (const r of [...targets, ...calldata]) unread.push(r.caveat.enforcer);
  }
  // An exact-call rule other than "no call at all" (the ETH-only rule) is not shown.
  for (const r of named("ExactCalldataEnforcer")) if (r.caveat.terms !== "0x") unread.push(r.caveat.enforcer);
  // ValueLte, Redeemer, LimitedCalls, Nonce and AllowedMethods rules only narrow a permission.

  return Object.freeze({
    permissionId: res.delegationHash,
    chainId: res.chainId,
    account: checksum(root?.delegator) ?? checksum(res.from),
    delegate: checksum(leaf?.delegate) ?? checksum(res.to) ?? (res.to as Address),
    delegationManager: checksum(res.delegationManager) ?? (res.delegationManager as Address),
    context: res.context,
    delegations: res.delegations,
    kind: amountRule?.kind ?? "unknown",
    asset,
    amount: amountRule?.amount ?? null,
    periodSeconds: amountRule?.kind === "periodic" ? amountRule.periodSeconds : null,
    amountPerSecond: amountRule?.kind === "stream" ? amountRule.amountPerSecond : null,
    startTime,
    expiry: before > 0 ? before : null,
    payees: Object.freeze(payees),
    unreadRules: Object.freeze(dedupeRules(unread)),
  });
}

function readAmountRule(name: ReadEnforcer, terms: Hex): AmountRule | null {
  switch (name) {
    case "NativeTokenPeriodTransferEnforcer": {
      const t = safely(() => decodeNativePeriod(terms));
      return t && { kind: "periodic", token: null, amount: t.periodAmount, periodSeconds: t.periodSeconds, startTime: t.startTime };
    }
    case "ERC20PeriodTransferEnforcer": {
      const t = safely(() => decodeErc20Period(terms));
      return t && { kind: "periodic", token: t.token, amount: t.periodAmount, periodSeconds: t.periodSeconds, startTime: t.startTime };
    }
    case "NativeTokenStreamingEnforcer": {
      const t = decodeNativeStream(terms);
      return t && { kind: "stream", token: null, amount: t.maxAmount, amountPerSecond: t.amountPerSecond, startTime: t.startTime };
    }
    case "ERC20StreamingEnforcer": {
      const t = decodeErc20Stream(terms);
      return t && { kind: "stream", token: t.token, amount: t.maxAmount, amountPerSecond: t.amountPerSecond, startTime: t.startTime };
    }
    case "NativeTokenTransferAmountEnforcer": {
      const t = decodeNativeTransferAmount(terms);
      return t && { kind: "allowance", token: null, amount: t.maxAmount };
    }
    case "ERC20TransferAmountEnforcer": {
      const t = decodeErc20TransferAmount(terms);
      return t && { kind: "allowance", token: t.token, amount: t.maxAmount };
    }
    default:
      return null;
  }
}

/* ---------------------------------------------------------------- term decoders (kit 2.0.0 / delegation-core 3.0.0 layouts) */

/** NativeTokenStreamingEnforcer: packed (uint256 initialAmount, uint256 maxAmount, uint256 amountPerSecond, uint256 startTime). */
export function decodeNativeStream(terms: Hex): { initialAmount: bigint; maxAmount: bigint; amountPerSecond: bigint; startTime: number } | null {
  const b = packed(terms, 128);
  if (!b) return null;
  const startTime = asTime(word(b, 0, 3));
  return startTime === null ? null : { initialAmount: word(b, 0, 0), maxAmount: word(b, 0, 1), amountPerSecond: word(b, 0, 2), startTime };
}

/** ERC20StreamingEnforcer: packed (address token, uint256 initialAmount, uint256 maxAmount, uint256 amountPerSecond, uint256 startTime). */
export function decodeErc20Stream(terms: Hex): { token: Address; initialAmount: bigint; maxAmount: bigint; amountPerSecond: bigint; startTime: number } | null {
  const b = packed(terms, 148);
  if (!b) return null;
  const startTime = asTime(word(b, 40, 3));
  if (startTime === null) return null;
  return { token: addressAt(b, 0), initialAmount: word(b, 40, 0), maxAmount: word(b, 40, 1), amountPerSecond: word(b, 40, 2), startTime };
}

/** NativeTokenTransferAmountEnforcer: uint256 maxAmount (the total ETH that may leave). */
export function decodeNativeTransferAmount(terms: Hex): { maxAmount: bigint } | null {
  const b = packed(terms, 32);
  return b ? { maxAmount: word(b, 0, 0) } : null;
}

/** ERC20TransferAmountEnforcer: packed (address token, uint256 maxAmount). */
export function decodeErc20TransferAmount(terms: Hex): { token: Address; maxAmount: bigint } | null {
  const b = packed(terms, 52);
  return b ? { token: addressAt(b, 0), maxAmount: word(b, 40, 0) } : null;
}

/* ---------------------------------------------------------------- helpers */

/** Values MetaMask could not read at all. Shared by validation and the request builder. */
function shapeProblems(spec: PermissionSpec): string[] {
  const problems: string[] = [];
  const add = (message: string) => {
    if (!problems.includes(message)) problems.push(message);
  };
  if (!Number.isSafeInteger(spec.chainId) || spec.chainId <= 0) add("The network for this permission is not valid. Switch MetaMask to the app's network, then ask again.");
  if (!isStrictAddress(spec.delegate) || ZERO_ADDRESS.test(spec.delegate)) {
    add("The key that would use this permission does not have a valid address. Check it, then ask again.");
  }
  if (spec.account !== undefined && !isStrictAddress(spec.account)) add("Your account address is not valid. Reconnect MetaMask, then ask again.");
  if (spec.asset.kind === "erc20" && (!isStrictAddress(spec.asset.token) || ZERO_ADDRESS.test(spec.asset.token))) {
    add("The token address is not valid. Pick a token from the app's token list, then ask again.");
  }
  if (spec.payees.some((p) => !isStrictAddress(p))) add("A recipient address is not valid. Check it, then ask again.");
  const amounts =
    spec.kind === "periodic" ? [spec.periodAmount] : spec.kind === "stream" ? [spec.initialAmount, spec.maxAmount, spec.amountPerSecond] : [spec.allowanceAmount];
  if (!amounts.every(isUint256)) add("An amount in this permission is not a valid number. Check the amounts, then ask again.");
  if (!isTime(spec.startTime) || !isTime(spec.expiry)) add("The start or end date is not a valid date. Ask again with a date like 2026-12-01.");
  if (spec.kind === "periodic" && (!Number.isSafeInteger(spec.periodSeconds) || spec.periodSeconds <= 0)) {
    add("The period must be at least one hour. Ask again with a longer period.");
  }
  if (typeof spec.justification !== "string") add("The note for MetaMask's screen is missing. Ask the assistant to propose this again.");
  return problems;
}

function isUint256(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n && value <= UINT256_MAX;
}

/** Whole unix seconds the kit can encode (a start of 0 is refused by its term encoders). */
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMESTAMP;
}

/** A 0x address with a valid checksum when mixed-case (what the kit and MetaMask accept). */
function isStrictAddress(value: unknown): value is Address {
  return typeof value === "string" && isAddress(value);
}

function checksum(value: unknown): Address | null {
  return typeof value === "string" && isAddress(value, { strict: false }) ? getAddress(value) : null;
}

function enforcerNameOf(address: string, fw: DelegationFrameworkConfig): ReadEnforcer | undefined {
  const a = address.toLowerCase();
  const pinned = (Object.entries(fw.enforcers) as [EnforcerName, string][]).find(([, at]) => at.toLowerCase() === a);
  if (pinned) return pinned[0];
  return (Object.entries(UNPINNED_ENFORCERS) as [UnpinnedEnforcerName, string][]).find(([, at]) => at.toLowerCase() === a)?.[0];
}

function erc20Asset(token: Address, tokens: TokenRegistry): AutomationAsset {
  const found = tokens.resolve(token);
  const asset: AutomationAsset =
    found.status === "listed"
      ? { kind: "erc20", token: found.token.address, symbol: found.token.symbol, decimals: found.token.decimals }
      : { kind: "erc20", token, symbol: UNLISTED_TOKEN_SYMBOL, decimals: 0 };
  return Object.freeze(asset);
}

/** The recipient of an ERC-20 permission: AllowedCalldataEnforcer pinning transfer's `to` (byte 4, one 32-byte word). */
function payeeOfTransferRule(terms: Hex): Address | null {
  const rule = safely(() => decodeAllowedCalldata(terms));
  if (!rule || rule.startIndex !== 4 || !/^0x0{24}[0-9a-fA-F]{40}$/.test(rule.value)) return null;
  return getAddress(`0x${rule.value.slice(26).toLowerCase()}`);
}

function dedupe(list: readonly Address[]): Address[] {
  const out: Address[] = [];
  for (const a of list) if (!out.some((b) => b.toLowerCase() === a.toLowerCase())) out.push(a);
  return out;
}

function dedupeRules(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const value = checksum(raw) ?? raw;
    if (!out.some((b) => b.toLowerCase() === value.toLowerCase())) out.push(value);
  }
  return out;
}

/** Decoders from grant.ts may throw on odd input (a bad checksum in mixed-case terms); reading never does. */
function safely<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** Exactly `bytes` bytes of hex (no 0x), or null. */
function packed(terms: Hex, bytes: number): string | null {
  if (typeof terms !== "string" || !terms.startsWith("0x")) return null;
  const hex = terms.slice(2);
  return hex.length === bytes * 2 && /^[0-9a-fA-F]*$/.test(hex) ? hex : null;
}

/** The i-th 32-byte word after `offset` hex characters. */
function word(hex: string, offset: number, i: number): bigint {
  return BigInt(`0x${hex.slice(offset + i * 64, offset + i * 64 + 64)}`);
}

function addressAt(hex: string, offset: number): Address {
  return getAddress(`0x${hex.slice(offset, offset + 40).toLowerCase()}`);
}

function asTime(value: bigint): number | null {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function toHex(n: bigint): Hex {
  return `0x${n.toString(16)}`;
}

/** Rejects after `ms` (with a marker the caller catches; it is never shown). */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
