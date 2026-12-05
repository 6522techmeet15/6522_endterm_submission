import { decodeDelegations, hashDelegation } from "@metamask/smart-accounts-kit/utils";
import type { DecodedDelegation, GrantRequest, GrantResponse } from "../../../core/permissions/grant.js";
import type { Address, Hex } from "../../../core/wallet/types.js";

/**
 * MetaMask Advanced Permissions (ERC-7715, `wallet_requestExecutionPermissions`).
 *
 * MetaMask shows its own permission screen; this adapter only sends the request and reads the
 * answer. The wire format follows @metamask/smart-accounts-kit 2.0.0 (`permissionRequestToRpc`).
 * We send it ourselves instead of calling the kit's actions because those report every call to
 * MetaMask's analytics endpoint, which a browser page can only turn off through Do-Not-Track.
 * Only the kit's pure helpers (decode, hash) are used here; they send nothing.
 *
 * Nothing here signs or sends a transaction. The response is untrusted until
 * `verifyGrant` (packages/core/permissions/grant.ts) has checked it against the request.
 */

export interface Eip1193Like {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** ERC-7715 permission types MetaMask offers (kit 2.0.0). The periodic ones are the only ones verifyGrant reads. */
export type PermissionType =
  | "native-token-periodic"
  | "erc20-token-periodic"
  | "native-token-stream"
  | "erc20-token-stream"
  | "native-token-allowance"
  | "erc20-token-allowance";

/** `wallet_getSupportedExecutionPermissions`, per permission type. */
export type SupportedPermissions = Readonly<Record<string, { readonly chainIds: readonly number[]; readonly ruleTypes: readonly string[] }>>;

export interface SupportCheck {
  readonly supported: boolean;
  readonly payeeRule: boolean;
  readonly expiryRule: boolean;
  readonly reasons: readonly string[];
}

/** MetaMask answered a permission request with something this app cannot read. */
const unreadableAnswer = (what: string) =>
  new Error(`MetaMask's permission answer could not be read: ${what}. Update MetaMask to the latest version, then try again.`);

export async function getSupportedPermissions(provider: Eip1193Like): Promise<{ raw: unknown; parsed: SupportedPermissions }> {
  const raw = await provider.request({ method: "wallet_getSupportedExecutionPermissions", params: [] });
  return { raw, parsed: parseSupported(raw) };
}

export function parseSupported(raw: unknown): SupportedPermissions {
  if (!isRecord(raw)) throw unreadableAnswer("the list of supported permissions is missing");
  const out: Record<string, { chainIds: number[]; ruleTypes: string[] }> = {};
  for (const [type, info] of Object.entries(raw)) {
    if (!isRecord(info) || !Array.isArray(info.chainIds) || !Array.isArray(info.ruleTypes)) continue;
    out[type] = {
      chainIds: info.chainIds.map((c) => (typeof c === "string" ? Number.parseInt(c, 16) : Number(c))).filter(Number.isFinite),
      ruleTypes: info.ruleTypes.filter((r): r is string => typeof r === "string"),
    };
  }
  return out;
}

export function checkSupport(supported: SupportedPermissions, type: PermissionType, chainId: number): SupportCheck {
  const info = supported[type];
  const reasons: string[] = [];
  if (!info) reasons.push(`The wallet does not offer ${type} permissions.`);
  else if (!info.chainIds.includes(chainId)) reasons.push(`The wallet does not offer ${type} on chain ${chainId}.`);
  const payeeRule = !!info?.ruleTypes.includes("payee");
  const expiryRule = !!info?.ruleTypes.includes("expiry");
  if (info && !expiryRule) reasons.push("The wallet does not accept an end date for this permission.");
  if (info && !payeeRule) reasons.push("The wallet cannot limit recipients for this permission.");
  return { supported: reasons.length === 0, payeeRule, expiryRule, reasons };
}

/**
 * The JSON-RPC request body for one permission (kit 2.0.0 wire format).
 * `includeFrom: false` leaves the account to MetaMask (its own tests and docs omit `from`);
 * `verifyGrant` still refuses a permission signed by any account other than the connected one.
 */
export function buildPermissionRequest(req: GrantRequest, justification: string, opts: { includeFrom?: boolean } = {}): Record<string, unknown> {
  const rules: Record<string, unknown>[] = [{ type: "expiry", data: { timestamp: req.expiry } }];
  if (req.payees.length > 0) rules.push({ type: "payee", data: { addresses: [...req.payees] } });
  const common = {
    periodAmount: toHex(req.periodAmount),
    periodDuration: req.periodSeconds,
    startTime: req.startTime,
    justification,
  };
  const permission =
    req.asset.kind === "native"
      ? { type: "native-token-periodic", data: common, isAdjustmentAllowed: false }
      : { type: "erc20-token-periodic", data: { tokenAddress: req.asset.token, ...common }, isAdjustmentAllowed: false };
  return {
    chainId: toHex(BigInt(req.chainId)),
    ...(opts.includeFrom === false ? {} : { from: req.account }),
    to: req.sessionAccount,
    permission,
    rules,
  };
}

export interface PermissionAnswer {
  readonly raw: unknown;
  readonly response: GrantResponse;
}

/** Opens MetaMask's permission screen. Throws if the user declines or the answer is malformed. */
export async function requestPermission(provider: Eip1193Like, req: GrantRequest, justification: string, opts: { includeFrom?: boolean } = {}): Promise<PermissionAnswer> {
  const raw = await provider.request({ method: "wallet_requestExecutionPermissions", params: [buildPermissionRequest(req, justification, opts)] });
  if (!Array.isArray(raw) || raw.length !== 1) throw unreadableAnswer("it should hold exactly one granted permission");
  return { raw, response: parsePermissionResponse(raw[0]) };
}

export async function getGrantedPermissions(provider: Eip1193Like): Promise<{ raw: unknown; responses: GrantResponse[]; unreadable: number }> {
  const raw = await provider.request({ method: "wallet_getGrantedExecutionPermissions", params: [] });
  if (!Array.isArray(raw)) throw unreadableAnswer("the list of granted permissions is missing");
  const responses: GrantResponse[] = [];
  let unreadable = 0;
  for (const item of raw) {
    try {
      responses.push(parsePermissionResponse(item));
    } catch {
      unreadable += 1;
    }
  }
  return { raw, responses, unreadable };
}

/** Strictly reads one permission object from the wallet. */
export function parsePermissionResponse(item: unknown): GrantResponse {
  if (!isRecord(item)) throw unreadableAnswer("it is not a permission");
  const { chainId, from, to, context, delegationManager } = item;
  if (typeof chainId !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainId)) throw unreadableAnswer("it has no network (chain ID)");
  if (!isAddress(to)) throw unreadableAnswer("it names no session account");
  if (from !== undefined && !isAddress(from)) throw unreadableAnswer("its account address is not valid");
  if (!isAddress(delegationManager)) throw unreadableAnswer("it names no permission manager contract");
  if (typeof context !== "string" || !/^0x[0-9a-fA-F]*$/.test(context) || context.length < 4) throw unreadableAnswer("it holds no permission data");
  const decoded = decodeContext(context as Hex);
  return {
    chainId: Number.parseInt(chainId, 16),
    ...(from !== undefined ? { from: from as string } : {}),
    to: to as string,
    delegationManager: delegationManager as string,
    context: context as Hex,
    ...decoded,
  };
}

/** Decodes a permission context into delegations (leaf first) and the leaf delegation's hash. */
export function decodeContext(context: Hex): { delegations: DecodedDelegation[]; delegationHash: Hex } {
  const delegations = decodeDelegations(context);
  if (delegations.length === 0) throw unreadableAnswer("its permission data holds no delegation");
  const leaf = delegations[0]!;
  return {
    delegations: delegations.map((d) => ({
      delegate: d.delegate,
      delegator: d.delegator,
      authority: d.authority,
      caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms as Hex, args: c.args as Hex })),
      salt: typeof d.salt === "bigint" ? d.salt : BigInt(d.salt),
      signature: d.signature as Hex,
    })),
    delegationHash: hashDelegation(leaf) as Hex,
  };
}

function toHex(n: bigint): Hex {
  return `0x${n.toString(16)}` as Hex;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isAddress(v: unknown): v is Address {
  return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
}
