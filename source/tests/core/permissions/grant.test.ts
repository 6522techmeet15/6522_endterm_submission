import { describe, expect, it } from "vitest";
import { DELEGATION_FRAMEWORK } from "../../../packages/shared/config/delegation.js";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import {
  decodeAllowedCalldata,
  decodeErc20Period,
  decodeNativePeriod,
  decodeTimestamp,
  grantCovers,
  ROOT_AUTHORITY,
  validateGrantRequest,
  verifyGrant,
  type DecodedCaveat,
  type GrantRequest,
  type GrantResponse,
} from "../../../packages/core/permissions/grant.js";

const FW = DELEGATION_FRAMEWORK.sepolia;
const E = FW.enforcers;
const USER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const SESSION = "0x1111111111111111111111111111111111111111" as Address;
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const MALLORY = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address;
const START = 1_800_000_000;
const WEEK = 604_800;

const u256 = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const u128 = (n: bigint | number) => BigInt(n).toString(16).padStart(32, "0");
const addr = (a: string) => a.slice(2).toLowerCase();

const request = (over: Partial<GrantRequest> = {}): GrantRequest => ({
  chainId: 11155111,
  account: USER,
  sessionAccount: SESSION,
  asset: { kind: "native" },
  periodAmount: 50_000_000_000_000_000n,
  periodSeconds: WEEK,
  startTime: START,
  expiry: START + 10 * 86400,
  payees: [PRIYA, RAHUL],
  ...over,
});

const cav = (enforcer: string, terms: string): DecodedCaveat => ({ enforcer, terms: terms as Hex, args: "0x" });
const nativePeriod = (amount: bigint, period = WEEK, start = START) => cav(E.NativeTokenPeriodTransferEnforcer, `0x${u256(amount)}${u256(period)}${u256(start)}`);
const erc20Period = (token: string, amount: bigint, period = WEEK, start = START) => cav(E.ERC20PeriodTransferEnforcer, `0x${addr(token)}${u256(amount)}${u256(period)}${u256(start)}`);
const timestamp = (before: number, after = 0) => cav(E.TimestampEnforcer, `0x${u128(after)}${u128(before)}`);
const targets = (...list: string[]) => cav(E.AllowedTargetsEnforcer, `0x${list.map(addr).join("")}`);
const exactEmpty = () => cav(E.ExactCalldataEnforcer, "0x");
const payeeCalldata = (p: string) => cav(E.AllowedCalldataEnforcer, `0x${u256(4)}${"0".repeat(24)}${addr(p)}`);

function response(caveats: DecodedCaveat[], over: Partial<GrantResponse> = {}, delegation: Record<string, unknown> = {}): GrantResponse {
  return {
    chainId: 11155111,
    from: USER,
    to: SESSION,
    delegationManager: FW.delegationManager,
    context: "0xc0" as Hex,
    delegationHash: `0x${"ab".repeat(32)}` as Hex,
    delegations: [{ delegate: SESSION, delegator: USER, authority: ROOT_AUTHORITY, caveats, salt: 1n, signature: "0x01" as Hex, ...delegation }],
    ...over,
  };
}

const metamaskNative = (req = request()) => [exactEmpty(), nativePeriod(req.periodAmount), timestamp(req.expiry), targets(...req.payees)];

describe("verifyGrant: a native ETH permission", () => {
  it("accepts exactly what was requested and reads every term from the delegation", () => {
    const v = verifyGrant(request(), response(metamaskNative()), FW);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.grant).toMatchObject({ periodAmount: 50_000_000_000_000_000n, periodSeconds: WEEK, startTime: START, expiry: START + 10 * 86400, payees: [PRIYA, RAHUL], extraRestrictions: [] });
    expect(v.grant.periodTerms).toBe(metamaskNative()[1]!.terms);
  });

  it("accepts a narrower grant (lower amount, earlier end, fewer recipients) and says so", () => {
    const v = verifyGrant(request(), response([exactEmpty(), nativePeriod(10n), timestamp(START + 86400), targets(PRIYA)]), FW);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.notes).toContain("The wallet granted a lower limit than requested.");
  });

  it.each([
    ["a higher limit", [exactEmpty(), nativePeriod(60_000_000_000_000_000n), timestamp(START + 10 * 86400), targets(PRIYA, RAHUL)], "higher than you asked"],
    ["another period", [exactEmpty(), nativePeriod(50_000_000_000_000_000n, 86400), timestamp(START + 10 * 86400), targets(PRIYA, RAHUL)], "The period is"],
    ["an earlier start", [exactEmpty(), nativePeriod(50_000_000_000_000_000n, WEEK, START - 3600), timestamp(START + 10 * 86400), targets(PRIYA, RAHUL)], "starts earlier"],
    ["a later end", [exactEmpty(), nativePeriod(50_000_000_000_000_000n), timestamp(START + 11 * 86400), targets(PRIYA, RAHUL)], "ends later"],
    ["no end date", [exactEmpty(), nativePeriod(50_000_000_000_000_000n), targets(PRIYA, RAHUL)], "no end date"],
    ["an end date of zero", [exactEmpty(), nativePeriod(50_000_000_000_000_000n), timestamp(0), targets(PRIYA, RAHUL)], "no end date"],
    ["no recipient rule", [exactEmpty(), nativePeriod(50_000_000_000_000_000n), timestamp(START + 10 * 86400)], "pay anyone"],
    ["an extra recipient", [exactEmpty(), nativePeriod(50_000_000_000_000_000n), timestamp(START + 10 * 86400), targets(PRIYA, MALLORY)], "did not name"],
    ["no limit at all", [exactEmpty(), timestamp(START + 10 * 86400), targets(PRIYA)], "no readable ETH limit"],
    ["contract calls allowed", [nativePeriod(50_000_000_000_000_000n), timestamp(START + 10 * 86400), targets(PRIYA)], "forbid contract calls"],
    ["a token limit instead of ETH", [exactEmpty(), erc20Period(USDC, 1n), timestamp(START + 10 * 86400), targets(PRIYA)], "for a token"],
    ["an unknown restriction", [...metamaskNative(), cav("0x000000000000000000000000000000000000dEaD", "0x")], "Unknown restriction"],
    ["two period limits", [exactEmpty(), nativePeriod(1n), nativePeriod(2n), timestamp(START + 10 * 86400), targets(PRIYA)], "More than one"],
    ["malformed limit terms", [exactEmpty(), cav(E.NativeTokenPeriodTransferEnforcer, "0x1234"), timestamp(START + 10 * 86400), targets(PRIYA)], "no readable ETH limit"],
  ])("refuses %s", (_name, caveats, message) => {
    const v = verifyGrant(request(), response(caveats as DecodedCaveat[]), FW);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.problems.join(" ")).toContain(message);
  });

  it.each([
    ["another chain", { chainId: 1 }, {}, "chain 1"],
    ["an untrusted DelegationManager", { delegationManager: MALLORY }, {}, "does not trust"],
    ["another session key in the answer", { to: MALLORY }, {}, "another session key"],
    ["another account in the answer", { from: MALLORY }, {}, "another account"],
    ["a delegation for another delegate", {}, { delegate: MALLORY }, "not for this app's session key"],
    ["a delegation signed by another account", {}, { delegator: MALLORY }, "not signed by your account"],
    ["a redelegation", {}, { authority: `0x${"12".repeat(32)}` }, "redelegation"],
  ])("refuses %s", (_name, over, delegation, message) => {
    const v = verifyGrant(request(), response(metamaskNative(), over, delegation), FW);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.problems.join(" ")).toContain(message);
  });

  it("refuses a chain of delegations", () => {
    const r = response(metamaskNative());
    const v = verifyGrant(request(), { ...r, delegations: [r.delegations[0]!, r.delegations[0]!] }, FW);
    expect(v.ok).toBe(false);
  });

  it("refuses a permission that lets the key pay anyone, also one saved from a request without recipients", () => {
    for (const req of [request(), request({ payees: [] })]) {
      const v = verifyGrant(req, response([exactEmpty(), nativePeriod(req.periodAmount), timestamp(req.expiry)]), FW);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.problems).toContain("The permission lets the session key pay anyone.");
    }
  });

  it("accepts narrowing extras but refuses a redeemer rule that excludes our key", () => {
    const ok = verifyGrant(request(), response([...metamaskNative(), cav(E.RedeemerEnforcer, `0x${addr(SESSION)}`), cav(E.LimitedCallsEnforcer, `0x${u256(5)}`)]), FW);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.grant.extraRestrictions).toEqual(["RedeemerEnforcer", "LimitedCallsEnforcer"]);
    const bad = verifyGrant(request(), response([...metamaskNative(), cav(E.RedeemerEnforcer, `0x${addr(MALLORY)}`)]), FW);
    expect(bad.ok).toBe(false);
  });
});

describe("verifyGrant: an ERC-20 permission", () => {
  const req = request({ asset: { kind: "erc20", token: USDC }, periodAmount: 100_000_000n, payees: [PRIYA] });
  const good = () => [erc20Period(USDC, 100_000_000n), timestamp(req.expiry), payeeCalldata(PRIYA)];

  it("accepts the token, limit and single recipient", () => {
    const v = verifyGrant(req, response(good()), FW);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.grant).toMatchObject({ asset: { kind: "erc20", token: USDC }, payees: [PRIYA] });
  });

  it.each([
    ["another token", [erc20Period(MALLORY, 100_000_000n), timestamp(req.expiry), payeeCalldata(PRIYA)], "another token"],
    ["another recipient", [erc20Period(USDC, 100_000_000n), timestamp(req.expiry), payeeCalldata(MALLORY)], "did not name"],
    ["no recipient rule", [erc20Period(USDC, 100_000_000n), timestamp(req.expiry)], "pay anyone"],
    ["two recipient rules", [erc20Period(USDC, 100_000_000n), timestamp(req.expiry), payeeCalldata(PRIYA), payeeCalldata(RAHUL)], "More than one recipient"],
    ["an ETH limit instead", [exactEmpty(), nativePeriod(1n), timestamp(req.expiry), payeeCalldata(PRIYA)], "for ETH"],
  ])("refuses %s", (_name, caveats, message) => {
    const v = verifyGrant(req, response(caveats as DecodedCaveat[]), FW);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.problems.join(" ")).toContain(message);
  });
});

describe("validateGrantRequest", () => {
  it("accepts a normal request", () => expect(validateGrantRequest(request())).toEqual([]));
  it.each([
    ["zero amount", { periodAmount: 0n }],
    ["a period under an hour", { periodSeconds: 60 }],
    ["an end before the start", { expiry: START }],
    ["more than 90 days", { expiry: START + 91 * 86400 }],
    ["no recipient", { payees: [] }],
    ["two recipients on a token permission", { asset: { kind: "erc20", token: USDC }, payees: [PRIYA, RAHUL] }],
    ["a duplicate recipient", { payees: [PRIYA, PRIYA.toLowerCase() as Address] }],
    ["the user's own account as recipient", { payees: [USER] }],
    ["the session key as recipient", { payees: [SESSION] }],
  ] as [string, Partial<GrantRequest>][])("refuses %s", (_name, over) => {
    expect(validateGrantRequest(request(over)).length).toBeGreaterThan(0);
  });
});

describe("grantCovers", () => {
  const v = verifyGrant(request(), response(metamaskNative()), FW);
  if (!v.ok) throw new Error("fixture");
  const grant = v.grant;
  it("covers a listed recipient within the limit, in time", () => {
    expect(grantCovers(grant, { asset: { kind: "native" }, to: PRIYA, amount: 1n }, START + 10)).toEqual([]);
  });
  it.each([
    ["another recipient", { asset: { kind: "native" as const }, to: MALLORY, amount: 1n }, START + 10],
    ["a token", { asset: { kind: "erc20" as const, token: USDC }, to: PRIYA, amount: 1n }, START + 10],
    ["more than a period's limit", { asset: { kind: "native" as const }, to: PRIYA, amount: grant.periodAmount + 1n }, START + 10],
    ["before the start", { asset: { kind: "native" as const }, to: PRIYA, amount: 1n }, START - 10],
    ["after the end", { asset: { kind: "native" as const }, to: PRIYA, amount: 1n }, grant.expiry],
    ["a zero amount", { asset: { kind: "native" as const }, to: PRIYA, amount: 0n }, START + 10],
  ])("does not cover %s", (_name, payment, now) => {
    expect(grantCovers(grant, payment, now).length).toBeGreaterThan(0);
  });
  it("covers nobody for a saved permission with no recipients", () => {
    expect(grantCovers({ ...grant, payees: [] }, { asset: { kind: "native" }, to: PRIYA, amount: 1n }, START + 10)).toContain("Recipient is not named in the permission.");
  });
});

describe("term decoders", () => {
  it("decode the packed layouts the enforcers use", () => {
    expect(decodeNativePeriod(nativePeriod(5n, 60, 7).terms)).toEqual({ periodAmount: 5n, periodSeconds: 60, startTime: 7 });
    expect(decodeErc20Period(erc20Period(USDC, 5n, 60, 7).terms)).toEqual({ token: USDC, periodAmount: 5n, periodSeconds: 60, startTime: 7 });
    expect(decodeTimestamp(timestamp(99, 3).terms)).toEqual({ after: 3, before: 99 });
    expect(decodeAllowedCalldata(payeeCalldata(PRIYA).terms)?.startIndex).toBe(4);
  });
  it("reject wrong lengths and non-hex", () => {
    expect(decodeNativePeriod("0x00" as Hex)).toBeNull();
    expect(decodeErc20Period(`0x${"z".repeat(232)}` as Hex)).toBeNull();
    expect(decodeTimestamp("0x" as Hex)).toBeNull();
    expect(decodeAllowedCalldata(`0x${u256(4)}` as Hex)).toBeNull();
  });
});
