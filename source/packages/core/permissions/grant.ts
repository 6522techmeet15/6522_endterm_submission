import { getAddress } from "ethers";
import type { Address, Hex } from "../wallet/types.js";
import type { DelegationFrameworkConfig, EnforcerName } from "../../shared/config/delegation.js";
import { sameAddress } from "../wallet/address.js";

/**
 * Pre-authorised payments (automatic mode): checking a permission the wallet granted.
 *
 * The user asks for a permission on our settings screen (GrantRequest); the wallet shows its own
 * screen and returns a signed delegation. Before the app ever uses it, `verifyGrant` decodes every
 * restriction in that delegation and accepts it only when it is the request or narrower: same
 * account, same session key, same asset, no more per period, same period, no earlier start, no
 * later end, and only the requested recipients. Anything it cannot read is refused, so the app
 * never shows the user terms that differ from what the contracts will enforce.
 *
 * Pure code: no RPC, no wallet. The adapter decodes the wallet's context into DecodedDelegation.
 */

export type GrantAsset = { readonly kind: "native" } | { readonly kind: "erc20"; readonly token: Address };

/** What the user asked for on the settings screen. Never filled from model output. */
export interface GrantRequest {
  readonly chainId: number;
  /** The user's account (the delegator). */
  readonly account: Address;
  /** The app's session key on this machine (the delegate). */
  readonly sessionAccount: Address;
  readonly asset: GrantAsset;
  /** Most that may leave per period, in wei or the token's smallest unit. */
  readonly periodAmount: bigint;
  readonly periodSeconds: number;
  /** Unix seconds. */
  readonly startTime: number;
  /** Unix seconds. */
  readonly expiry: number;
  /** Allowed recipients: at least one. A permission that lets the session key pay anyone is never asked for or used. */
  readonly payees: readonly Address[];
}

export interface DecodedCaveat {
  readonly enforcer: string;
  readonly terms: Hex;
  readonly args: Hex;
}

export interface DecodedDelegation {
  readonly delegate: string;
  readonly delegator: string;
  readonly authority: string;
  readonly caveats: readonly DecodedCaveat[];
  readonly salt: bigint;
  readonly signature: Hex;
}

/** The wallet's answer, after the adapter decoded `context`. */
export interface GrantResponse {
  readonly chainId: number;
  readonly from?: string;
  readonly to: string;
  readonly delegationManager: string;
  /** Opaque bytes passed back to DelegationManager.redeemDelegations. */
  readonly context: Hex;
  /** Leaf first. */
  readonly delegations: readonly DecodedDelegation[];
  /** EIP-712 hash of the leaf delegation (the key enforcers count spending under). */
  readonly delegationHash: Hex;
}

/** A permission the app checked and may use. Every field was read from the signed delegation. */
export interface Grant {
  readonly chainId: number;
  readonly account: Address;
  readonly sessionAccount: Address;
  readonly delegationManager: Address;
  readonly delegationHash: Hex;
  readonly context: Hex;
  readonly asset: GrantAsset;
  readonly periodAmount: bigint;
  readonly periodSeconds: number;
  readonly startTime: number;
  readonly expiry: number;
  /** Raw terms of the per-period rule, needed to read the amount still available on-chain. */
  readonly periodTerms: Hex;
  /** Enforced on-chain. Never empty: verifyGrant refuses a permission without a recipient rule. */
  readonly payees: readonly Address[];
  /** Extra restrictions the wallet added (they can only narrow the permission). */
  readonly extraRestrictions: readonly string[];
}

export type GrantVerification =
  | { readonly ok: true; readonly grant: Grant; readonly notes: readonly string[] }
  | { readonly ok: false; readonly problems: readonly string[] };

export const ROOT_AUTHORITY = `0x${"f".repeat(64)}` as Hex;

/** How far the wallet's start time may be before ours (clock differences), in seconds. */
const START_SLACK_SECONDS = 600;

/** Restrictions that only narrow a permission; accepted when present, and named to the user. */
const NARROWING: readonly EnforcerName[] = [
  "ValueLteEnforcer",
  "RedeemerEnforcer",
  "LimitedCallsEnforcer",
  "NonceEnforcer",
  "AllowedMethodsEnforcer",
  "ERC20TransferAmountEnforcer",
  "NativeTokenTransferAmountEnforcer",
];

export function validateGrantRequest(req: GrantRequest): string[] {
  const problems: string[] = [];
  if (req.periodAmount <= 0n) problems.push("The amount per period must be more than zero.");
  if (!Number.isInteger(req.periodSeconds) || req.periodSeconds < 3600) problems.push("The period must be at least one hour.");
  if (!Number.isInteger(req.expiry) || req.expiry <= req.startTime) problems.push("The end must be after the start.");
  if (req.expiry - req.startTime > 90 * 86400) problems.push("A permission may last at most 90 days.");
  if (req.payees.length === 0) problems.push("Name at least one recipient: the app's key is never allowed to pay anyone.");
  if (req.asset.kind === "erc20" && req.payees.length > 1) {
    problems.push("A token permission can name only one recipient (a MetaMask limit). Ask for one per recipient.");
  }
  if (new Set(req.payees.map((p) => p.toLowerCase())).size !== req.payees.length) problems.push("A recipient is listed twice.");
  if (req.payees.some((p) => sameAddress(p, req.account) || sameAddress(p, req.sessionAccount))) {
    problems.push("Recipients cannot include your own account or the session key.");
  }
  return problems;
}

export function verifyGrant(req: GrantRequest, res: GrantResponse, fw: DelegationFrameworkConfig): GrantVerification {
  const problems: string[] = [];
  const notes: string[] = [];
  const fail = (msg: string) => problems.push(msg);

  if (res.chainId !== req.chainId) fail(`Granted for chain ${res.chainId}, requested ${req.chainId}.`);
  if (!sameAddress(res.delegationManager, fw.delegationManager)) fail("The permission names a DelegationManager the app does not trust.");
  if (!sameAddress(res.to, req.sessionAccount)) fail("The permission was granted to another session key.");
  if (res.from !== undefined && !sameAddress(res.from, req.account)) fail("The permission was granted by another account.");
  if (res.delegations.length !== 1) {
    fail(`The permission is a chain of ${res.delegations.length} delegations; only a single delegation is supported.`);
    return { ok: false, problems };
  }
  const d = res.delegations[0]!;
  if (!sameAddress(d.delegator, req.account)) fail("The delegation is not signed by your account.");
  if (!sameAddress(d.delegate, req.sessionAccount)) fail("The delegation is not for this app's session key.");
  if (d.authority.toLowerCase() !== ROOT_AUTHORITY) fail("The delegation is a redelegation, not a direct permission from your account.");

  // Name every restriction; an unknown one means we cannot say what was granted.
  const byName = new Map<EnforcerName, DecodedCaveat[]>();
  for (const caveat of d.caveats) {
    const name = enforcerName(caveat.enforcer, fw);
    if (!name) {
      fail(`Unknown restriction (enforcer ${caveat.enforcer}); the app cannot show what it allows.`);
      continue;
    }
    byName.set(name, [...(byName.get(name) ?? []), caveat]);
  }
  const one = (name: EnforcerName): DecodedCaveat | undefined => {
    const list = byName.get(name) ?? [];
    if (list.length > 1) fail(`More than one ${name} restriction.`);
    return list[0];
  };

  // Amount per period, for the requested asset only.
  let periodAmount = 0n;
  let periodSeconds = 0;
  let startTime = 0;
  const native = one("NativeTokenPeriodTransferEnforcer");
  const erc20 = one("ERC20PeriodTransferEnforcer");
  if (req.asset.kind === "native") {
    if (erc20) fail("The permission is for a token, not ETH.");
    const t = native ? decodeNativePeriod(native.terms) : null;
    if (!t) fail("The permission has no readable ETH limit per period.");
    else ({ periodAmount, periodSeconds, startTime } = t);
    // ETH only as plain value transfers: no contract calls under this permission.
    const exact = one("ExactCalldataEnforcer");
    if (!exact || exact.terms !== "0x") fail("The ETH permission does not forbid contract calls (expected an empty-calldata rule).");
  } else {
    if (native) fail("The permission is for ETH, not the requested token.");
    const t = erc20 ? decodeErc20Period(erc20.terms) : null;
    if (!t) fail("The permission has no readable token limit per period.");
    else {
      if (!sameAddress(t.token, req.asset.token)) fail("The permission is for another token.");
      ({ periodAmount, periodSeconds, startTime } = t);
    }
    if (byName.has("ExactCalldataEnforcer")) notes.push("Exact-calldata restriction present on a token permission.");
  }
  if (periodAmount > req.periodAmount) fail("The limit per period is higher than you asked for.");
  if (periodAmount === 0n && problems.length === 0) fail("The limit per period is zero.");
  if (periodAmount < req.periodAmount && periodAmount > 0n) notes.push("The wallet granted a lower limit than requested.");
  if (periodSeconds !== 0 && periodSeconds !== req.periodSeconds) fail(`The period is ${periodSeconds}s, not ${req.periodSeconds}s.`);
  if (startTime !== 0 && startTime < req.startTime - START_SLACK_SECONDS) fail("The permission starts earlier than you asked.");

  // End date.
  const ts = one("TimestampEnforcer");
  const window = ts ? decodeTimestamp(ts.terms) : null;
  let expiry = 0;
  if (!window || window.before === 0) fail("The permission has no end date.");
  else {
    expiry = window.before;
    if (expiry > req.expiry) fail("The permission ends later than you asked.");
    if (window.after > 0 && window.after > startTime) startTime = window.after;
  }

  // Recipients.
  let payees: Address[] = [];
  if (req.asset.kind === "native") {
    const targets = one("AllowedTargetsEnforcer");
    if (targets) {
      const list = decodeAddresses(targets.terms);
      if (!list) fail("Unreadable recipient list.");
      else payees = list;
    }
  } else {
    const calldata = byName.get("AllowedCalldataEnforcer") ?? [];
    for (const c of calldata) {
      const rule = decodeAllowedCalldata(c.terms);
      if (!rule) fail("Unreadable calldata restriction.");
      else if (rule.startIndex === 4 && rule.value.length === 66) payees.push(getAddress(`0x${rule.value.slice(26)}`) as Address);
      else notes.push(`Calldata restriction at byte ${rule.startIndex}.`);
    }
    if (payees.length > 1) fail("More than one recipient rule on a token permission (they could never all hold).");
  }
  if (payees.length === 0) fail("The permission lets the session key pay anyone.");
  for (const p of payees) if (!req.payees.some((q) => sameAddress(p, q))) fail(`The permission allows a recipient you did not name: ${p}.`);

  // Extra restrictions only narrow; name them so the dashboard can show them.
  const extraRestrictions: string[] = [];
  for (const name of NARROWING) if (byName.has(name)) extraRestrictions.push(name);
  if (byName.has("RedeemerEnforcer")) {
    const r = decodeAddresses(byName.get("RedeemerEnforcer")![0]!.terms);
    if (!r || !r.some((a) => sameAddress(a, req.sessionAccount))) fail("The redeemer rule does not allow this app's session key.");
  }
  for (const name of byName.keys()) {
    const handled: EnforcerName[] = [
      "NativeTokenPeriodTransferEnforcer",
      "ERC20PeriodTransferEnforcer",
      "ExactCalldataEnforcer",
      "TimestampEnforcer",
      "AllowedTargetsEnforcer",
      "AllowedCalldataEnforcer",
      ...NARROWING,
    ];
    if (!handled.includes(name)) fail(`Unexpected restriction ${name}.`);
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    notes,
    grant: Object.freeze({
      chainId: res.chainId,
      account: getAddress(d.delegator) as Address,
      sessionAccount: getAddress(d.delegate) as Address,
      delegationManager: getAddress(res.delegationManager) as Address,
      delegationHash: res.delegationHash,
      context: res.context,
      asset: req.asset,
      periodAmount,
      periodSeconds,
      startTime,
      expiry,
      periodTerms: (req.asset.kind === "native" ? native : erc20)!.terms,
      payees: Object.freeze(payees),
      extraRestrictions: Object.freeze(extraRestrictions),
    }),
  };
}

/** Does this payment fit the grant's static terms? The remaining amount is read on-chain separately. */
export function grantCovers(grant: Grant, payment: { asset: GrantAsset; to: Address; amount: bigint }, nowSeconds: number): string[] {
  const reasons: string[] = [];
  if (payment.asset.kind !== grant.asset.kind || (payment.asset.kind === "erc20" && grant.asset.kind === "erc20" && !sameAddress(payment.asset.token, grant.asset.token))) {
    reasons.push("Not the asset this permission covers.");
  }
  if (!grant.payees.some((p) => sameAddress(p, payment.to))) reasons.push("Recipient is not named in the permission.");
  if (payment.amount <= 0n) reasons.push("Amount must be more than zero.");
  if (payment.amount > grant.periodAmount) reasons.push("More than the permission allows in one period.");
  if (nowSeconds < grant.startTime) reasons.push("The permission has not started yet.");
  if (nowSeconds >= grant.expiry) reasons.push("The permission has ended.");
  return reasons;
}

/* ------------------------------------------------------------------ term decoders */

/** NativeTokenPeriodTransferEnforcer: packed (uint256 periodAmount, uint256 periodDuration, uint256 startDate). */
export function decodeNativePeriod(terms: Hex): { periodAmount: bigint; periodSeconds: number; startTime: number } | null {
  const b = body(terms, 96);
  if (!b) return null;
  return { periodAmount: word(b, 0), periodSeconds: Number(word(b, 1)), startTime: Number(word(b, 2)) };
}

/** ERC20PeriodTransferEnforcer: packed (address token, uint256 periodAmount, uint256 periodDuration, uint256 startDate). */
export function decodeErc20Period(terms: Hex): { token: Address; periodAmount: bigint; periodSeconds: number; startTime: number } | null {
  const b = body(terms, 116);
  if (!b) return null;
  const rest = b.slice(40);
  return { token: getAddress(`0x${b.slice(0, 40)}`) as Address, periodAmount: word(rest, 0), periodSeconds: Number(word(rest, 1)), startTime: Number(word(rest, 2)) };
}

/** TimestampEnforcer: packed (uint128 afterThreshold, uint128 beforeThreshold). Zero disables a side. */
export function decodeTimestamp(terms: Hex): { after: number; before: number } | null {
  const b = body(terms, 32);
  if (!b) return null;
  return { after: Number(BigInt(`0x${b.slice(0, 32)}`)), before: Number(BigInt(`0x${b.slice(32)}`)) };
}

/** AllowedTargetsEnforcer / RedeemerEnforcer: packed addresses, 20 bytes each. */
export function decodeAddresses(terms: Hex): Address[] | null {
  const hex = terms.slice(2);
  if (hex.length === 0 || hex.length % 40 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out: Address[] = [];
  for (let i = 0; i < hex.length; i += 40) out.push(getAddress(`0x${hex.slice(i, i + 40)}`) as Address);
  return out;
}

/** AllowedCalldataEnforcer: packed (uint256 startIndex, bytes value). */
export function decodeAllowedCalldata(terms: Hex): { startIndex: number; value: Hex } | null {
  const hex = terms.slice(2);
  if (hex.length <= 64 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  return { startIndex: Number(BigInt(`0x${hex.slice(0, 64)}`)), value: `0x${hex.slice(64)}` as Hex };
}

function body(terms: Hex, bytes: number): string | null {
  const hex = terms.slice(2);
  if (hex.length !== bytes * 2 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  return hex;
}

function word(hex: string, i: number): bigint {
  return BigInt(`0x${hex.slice(i * 64, i * 64 + 64)}`);
}

function enforcerName(address: string, fw: DelegationFrameworkConfig): EnforcerName | undefined {
  return (Object.entries(fw.enforcers) as [EnforcerName, string][]).find(([, a]) => sameAddress(a, address))?.[0];
}
