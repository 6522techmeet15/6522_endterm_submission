/**
 * Test helpers: what MetaMask answers to an ERC-7715 permission request, for tests of the automations
 * (permission-requests.test.ts, and the service's tests). Delegations are built with the kit's pure
 * helpers (caveat builders, encodeDelegations; no analytics) in the shape of the kit's scope builders,
 * which MetaMask's permission Snap follows: a "no contract call" rule (ETH) or "no ETH" rule (token),
 * the amount rule, the expiry as TimestampEnforcer, and recipients as AllowedTargetsEnforcer (ETH) or
 * AllowedCalldataEnforcer on transfer's `to` (token). Allowance start times go in TimestampEnforcer's
 * lower bound (an assumption: not yet seen on Sepolia).
 *
 * Tests only: the signature is a dummy, so nothing built here can be redeemed.
 */
import { createCaveatBuilder, encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { pad } from "viem";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { parsePermissionResponse, type Eip1193Like } from "../../../packages/adapters/wallets/metamask/advanced-permissions.js";
import { DELEGATION_FRAMEWORK, type DelegationFrameworkConfig } from "../../../packages/shared/config/delegation.js";
import { ROOT_AUTHORITY, type GrantResponse } from "../../../packages/core/permissions/grant.js";
import { buildExecutionPermissionRequest, UNPINNED_ENFORCERS } from "../../../packages/core/automations/permission-requests.js";
import type { AutomationAsset, ExecutionPermissionType, PermissionSpec } from "../../../packages/core/automations/types.js";

export const TEST_FRAMEWORK: DelegationFrameworkConfig = DELEGATION_FRAMEWORK.sepolia;

/** A dummy 65-byte signature. */
const SIGNATURE = `0x${"11".repeat(65)}` as Hex;

export interface TestCaveat {
  readonly enforcer: Address;
  readonly terms: Hex;
  readonly args: Hex;
}

/** One permission as MetaMask returns it, and the same read by parsePermissionResponse. */
export interface FakeGrant {
  readonly raw: Record<string, unknown>;
  readonly response: GrantResponse;
}

/** The leaf delegation's caveats MetaMask would sign for `spec`. */
export function caveatsForSpec(spec: PermissionSpec, fw: DelegationFrameworkConfig = TEST_FRAMEWORK): TestCaveat[] {
  const b = createCaveatBuilder({
    DelegationManager: fw.delegationManager as Hex,
    EntryPoint: `0x${"0".repeat(40)}`,
    SimpleFactory: `0x${"0".repeat(40)}`,
    implementations: {},
    caveatEnforcers: { ...(fw.enforcers as Record<string, Hex>), ...UNPINNED_ENFORCERS },
  });
  const token = spec.asset.kind === "erc20" ? spec.asset.token : null;
  if (token === null) b.addCaveat("exactCalldata", { calldata: "0x" });
  else b.addCaveat("valueLte", { maxValue: 0n });
  switch (spec.kind) {
    case "periodic": {
      const period = { periodAmount: spec.periodAmount, periodDuration: spec.periodSeconds, startDate: spec.startTime };
      if (token === null) b.addCaveat("nativeTokenPeriodTransfer", period);
      else b.addCaveat("erc20PeriodTransfer", { tokenAddress: token, ...period });
      break;
    }
    case "stream": {
      const stream = { initialAmount: spec.initialAmount, maxAmount: spec.maxAmount, amountPerSecond: spec.amountPerSecond, startTime: spec.startTime };
      if (token === null) b.addCaveat("nativeTokenStreaming", stream);
      else b.addCaveat("erc20Streaming", { tokenAddress: token, ...stream });
      break;
    }
    case "allowance":
      if (token === null) b.addCaveat("nativeTokenTransferAmount", { maxAmount: spec.allowanceAmount });
      else b.addCaveat("erc20TransferAmount", { tokenAddress: token, maxAmount: spec.allowanceAmount });
      break;
  }
  b.addCaveat("timestamp", { afterThreshold: spec.kind === "allowance" ? spec.startTime : 0, beforeThreshold: spec.expiry });
  if (spec.payees.length > 0) {
    if (token === null) b.addCaveat("allowedTargets", { targets: [...spec.payees] });
    else for (const payee of spec.payees) b.addCaveat("allowedCalldata", { startIndex: 4, value: pad(payee, { size: 32 }) });
  }
  return b.build().map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args }));
}

/** A granted permission with any caveats. `chain` adds delegations after the leaf (a redelegation chain, root last). */
export function grantFromCaveats(opts: {
  readonly account: Address;
  readonly delegate: Address;
  readonly caveats: readonly TestCaveat[];
  readonly chainId?: number;
  readonly salt?: bigint;
  readonly framework?: DelegationFrameworkConfig;
  readonly permission?: Record<string, unknown>;
  readonly rules?: readonly Record<string, unknown>[];
  readonly chain?: readonly { readonly delegate: Address; readonly delegator: Address; readonly caveats: readonly TestCaveat[] }[];
}): FakeGrant {
  const fw = opts.framework ?? TEST_FRAMEWORK;
  const leaf = { delegate: opts.delegate, delegator: opts.account, caveats: opts.caveats };
  const delegations = [leaf, ...(opts.chain ?? [])].map((d, i) => ({
    delegate: d.delegate,
    delegator: d.delegator,
    authority: ROOT_AUTHORITY,
    caveats: d.caveats.map((c) => ({ ...c })),
    salt: `0x${((opts.salt ?? 1n) + BigInt(i)).toString(16)}` as Hex,
    signature: SIGNATURE,
  }));
  const raw: Record<string, unknown> = {
    chainId: `0x${(opts.chainId ?? 11155111).toString(16)}`,
    from: opts.account,
    to: opts.delegate,
    ...(opts.permission ? { permission: opts.permission } : {}),
    ...(opts.rules ? { rules: opts.rules } : {}),
    context: encodeDelegations(delegations),
    dependencies: [],
    delegationManager: fw.delegationManager,
  };
  return { raw, response: parsePermissionResponse(raw) };
}

/** What MetaMask grants for `spec`, signed by `account` (default: spec.account). */
export function fakeGrantForSpec(
  spec: PermissionSpec,
  opts: { readonly account?: Address; readonly salt?: bigint; readonly framework?: DelegationFrameworkConfig; readonly extraCaveats?: readonly TestCaveat[] } = {},
): FakeGrant {
  const account = opts.account ?? spec.account;
  // error-message-ok: test helper, never shown to a user
  if (!account) throw new Error("fakeGrantForSpec needs an account: set spec.account or opts.account.");
  const wire = buildExecutionPermissionRequest(spec);
  return grantFromCaveats({
    account,
    delegate: spec.delegate,
    caveats: [...caveatsForSpec(spec, opts.framework), ...(opts.extraCaveats ?? [])],
    chainId: spec.chainId,
    ...(opts.salt !== undefined ? { salt: opts.salt } : {}),
    ...(opts.framework ? { framework: opts.framework } : {}),
    permission: wire.permission as Record<string, unknown>,
    rules: wire.rules as Record<string, unknown>[],
  });
}

/** The inverse of buildExecutionPermissionRequest: the spec a wire request asks for (token symbol "TOKEN", 6 decimals). */
export function specFromWireRequest(request: unknown): PermissionSpec {
  const r = request as {
    chainId: string;
    from?: Address;
    to: Address;
    permission: { type: ExecutionPermissionType; data: Record<string, unknown> };
    rules: { type: string; data: { timestamp?: number; addresses?: Address[] } }[];
  };
  const data = r.permission.data;
  const asset: AutomationAsset = r.permission.type.startsWith("erc20")
    ? { kind: "erc20", token: data.tokenAddress as Address, symbol: "TOKEN", decimals: 6 }
    : { kind: "native", symbol: "ETH", decimals: 18 };
  const base = {
    chainId: Number.parseInt(r.chainId, 16),
    ...(r.from !== undefined ? { account: r.from } : {}),
    delegate: r.to,
    asset,
    startTime: data.startTime as number,
    expiry: r.rules.find((x) => x.type === "expiry")?.data.timestamp ?? 0,
    payees: r.rules.find((x) => x.type === "payee")?.data.addresses ?? [],
    justification: typeof data.justification === "string" ? data.justification : "",
  };
  const amount = (key: string) => BigInt(data[key] as string);
  if (r.permission.type.endsWith("-periodic")) return { ...base, kind: "periodic", periodAmount: amount("periodAmount"), periodSeconds: data.periodDuration as number };
  if (r.permission.type.endsWith("-stream")) {
    return { ...base, kind: "stream", initialAmount: amount("initialAmount"), maxAmount: amount("maxAmount"), amountPerSecond: amount("amountPerSecond") };
  }
  return { ...base, kind: "allowance", allowanceAmount: amount("allowanceAmount") };
}

export interface FakePermissionProvider extends Eip1193Like {
  /** Every request received, in order. */
  readonly calls: { readonly method: string; readonly params?: unknown }[];
  /** Permissions granted so far, as `wallet_getGrantedExecutionPermissions` lists them. */
  readonly granted: Record<string, unknown>[];
}

/**
 * A fake MetaMask for ERC-7715: grants every request exactly as asked (signed by `account`), lists what
 * it granted, and says which types it offers. `decline` is thrown instead of granting (e.g. { code: 4001 }).
 * `supported: null` makes `wallet_getSupportedExecutionPermissions` fail. Other methods answer 4200.
 */
export function fakePermissionProvider(opts: {
  readonly account: Address;
  readonly chainId?: number;
  readonly decline?: unknown;
  readonly supported?: readonly ExecutionPermissionType[] | null;
  readonly ruleTypes?: readonly string[];
}): FakePermissionProvider {
  const calls: { method: string; params?: unknown }[] = [];
  const granted: Record<string, unknown>[] = [];
  const chainId = opts.chainId ?? 11155111;
  const all: ExecutionPermissionType[] = [
    "native-token-periodic",
    "erc20-token-periodic",
    "native-token-stream",
    "erc20-token-stream",
    "native-token-allowance",
    "erc20-token-allowance",
  ];
  return {
    calls,
    granted,
    async request(args) {
      calls.push(args.params === undefined ? { method: args.method } : { method: args.method, params: args.params });
      switch (args.method) {
        case "wallet_requestExecutionPermissions": {
          if (opts.decline !== undefined) throw opts.decline;
          const spec = specFromWireRequest((args.params as unknown[])[0]);
          const grant = fakeGrantForSpec(spec, { account: opts.account, salt: BigInt(granted.length + 1) });
          granted.push(grant.raw);
          return [grant.raw];
        }
        case "wallet_getGrantedExecutionPermissions":
          return [...granted];
        case "wallet_getSupportedExecutionPermissions":
          if (opts.supported === null) throw { code: -32601, message: "The method does not exist." };
          return Object.fromEntries(
            (opts.supported ?? all).map((type) => [type, { chainIds: [`0x${chainId.toString(16)}`], ruleTypes: [...(opts.ruleTypes ?? ["expiry", "payee", "redeemer"])] }]),
          );
        default:
          throw { code: 4200, message: "The method is not supported." };
      }
    },
  };
}
