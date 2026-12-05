import { describe, expect, it, vi } from "vitest";
import type { Address, Hex } from "../../../../../../packages/core/wallet/index.js";
import type { RedeemOutcome } from "../../../../../../packages/adapters/wallets/session/delegation-redeemer.js";
import { MemorySessionKeyStore } from "../../../../../../packages/adapters/wallets/session/session-key.js";
import type { GrantedPermissionInfo, ScheduleView } from "#packages/core/automations/index.js";
import { ROOT_AUTHORITY, type DecodedDelegation, type GrantRequest } from "../../../../../../packages/core/permissions/grant.js";
import { DELEGATION_FRAMEWORK } from "../../../../../../packages/shared/config/delegation.js";
import { refusalMessage } from "@/features/automations/lib/permission-pay";
import {
  APP_KEY_MISSING_MESSAGE,
  canCancelTicket,
  canPayNow,
  canRevoke,
  canShareClaimLink,
  GRANT_MISMATCH_MESSAGE,
  NOTHING_RELEASED_MESSAGE,
  payScheduleNow,
  type PayNowDeps,
} from "@/features/automations/lib/schedules";

const FW = DELEGATION_FRAMEWORK.sepolia;
const CHAIN = 11155111;
const ACCOUNT: Address = "0x1111111111111111111111111111111111111111";
const PAYEE: Address = "0x4444444444444444444444444444444444444444";
const PERMISSION_ID = `0x${"ab".repeat(32)}` as Hex;
const TX = `0x${"cd".repeat(32)}` as Hex;
const START = 1_800_000_000;
const EXPIRY = START + 30 * 86_400;
const WEEK = 604_800;
const AMOUNT = 50_000_000_000_000_000n;
const GWEI = 1_000_000_000n;

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");

/** A periodic ETH permission as MetaMask signs it (the rules verifyGrant reads). */
function periodicLeaf(delegate: Address, periodAmount = AMOUNT): DecodedDelegation {
  return {
    delegate,
    delegator: ACCOUNT,
    authority: ROOT_AUTHORITY,
    caveats: [
      { enforcer: FW.enforcers.NativeTokenPeriodTransferEnforcer, terms: `0x${word(periodAmount)}${word(WEEK)}${word(START)}`, args: "0x" },
      { enforcer: FW.enforcers.ExactCalldataEnforcer, terms: "0x", args: "0x" },
      { enforcer: FW.enforcers.TimestampEnforcer, terms: `0x${word(0).slice(32)}${word(EXPIRY).slice(32)}`, args: "0x" },
      { enforcer: FW.enforcers.AllowedTargetsEnforcer, terms: PAYEE, args: "0x" },
    ],
    salt: 1n,
    signature: "0x00",
  };
}

function permission(delegate: Address, over: Partial<GrantedPermissionInfo> = {}): GrantedPermissionInfo {
  return {
    permissionId: PERMISSION_ID,
    chainId: CHAIN,
    account: ACCOUNT,
    delegate,
    delegationManager: FW.delegationManager as Address,
    context: "0x1234",
    delegations: [periodicLeaf(delegate)],
    kind: "periodic",
    asset: { kind: "native", symbol: "ETH", decimals: 18 },
    amount: AMOUNT,
    periodSeconds: WEEK,
    amountPerSecond: null,
    startTime: START,
    expiry: EXPIRY,
    payees: [PAYEE],
    unreadRules: [],
    ...over,
  };
}

function schedule(delegate: Address, over: Partial<ScheduleView> = {}, perm: Partial<GrantedPermissionInfo> = {}): ScheduleView {
  return {
    permissionId: PERMISSION_ID,
    feature: "recurring_payment",
    title: "Pay riya 0.05 ETH every week",
    status: "active",
    delegate,
    delegateIsAppKey: true,
    details: [{ label: "Amount", value: "0.05 ETH every week" }],
    permission: permission(delegate, perm),
    source: "both",
    ...over,
  };
}


const KEY: Address = "0x2222222222222222222222222222222222222222";
const ANY: Address = "0x0000000000000000000000000000000000000a11";
/** A ticket row: a one-off payment whose delegate is "anyone", inside a spend limit. */
const ticketRow = (status: ScheduleView["status"]) =>
  schedule(ANY, { status, delegateIsAppKey: false, ticket: { budgetId: `0x${"ef".repeat(32)}`, shared: false }, feature: "scheduled_payment" }, { periodSeconds: 7 * 86_400 });

describe("Pay now", () => {
  async function setup(over: Partial<PayNowDeps> = {}, outcome: RedeemOutcome = { status: "confirmed", hash: TX, gasUsed: 927_074n, blockNumber: 9n }) {
    const keys = new MemorySessionKeyStore();
    const key = await keys.create(ACCOUNT, CHAIN);
    const request: GrantRequest = {
      chainId: CHAIN,
      account: ACCOUNT,
      sessionAccount: key.address,
      asset: { kind: "native" },
      periodAmount: AMOUNT,
      periodSeconds: WEEK,
      startTime: START,
      expiry: EXPIRY,
      payees: [PAYEE],
    };
    const redeem = vi.fn(async () => outcome);
    const redeemRaw = vi.fn(async () => outcome);
    const deps: PayNowDeps = {
      account: ACCOUNT,
      chainId: CHAIN,
      framework: FW,
      keys,
      redeemer: { redeem, balance: async () => 10n ** 17n, gasPrice: async () => GWEI },
      redeemRaw,
      grantRequestOf: () => request,
      streamSpent: async () => 0n,
      nowSeconds: () => START + 100,
      fundHint: "Send it a little ETH in Settings, Automatic payments, then try again.",
      ...over,
    };
    return { key, deps, redeem, redeemRaw, request };
  }

  it("pays one period's amount with the app key after checking what MetaMask granted", async () => {
    const { key, deps, redeem, redeemRaw } = await setup();
    const message = await payScheduleNow(schedule(key.address), deps);
    expect(message).toEqual({ tone: "positive", text: "Paid 0.05 ETH to 0x4444…4444. The network confirmed it.", hash: TX });
    expect(redeem).toHaveBeenCalledTimes(1);
    const [signer, grant, execution] = redeem.mock.calls[0] as unknown as [{ address: string }, { periodAmount: bigint }, { target: string; value: bigint }];
    expect(signer.address).toBe(key.address);
    expect(grant.periodAmount).toBe(AMOUNT);
    expect(execution).toMatchObject({ target: PAYEE, value: AMOUNT });
    expect(redeemRaw).not.toHaveBeenCalled();
  });

  it("refuses when MetaMask signed more than the app asked for", async () => {
    const { key, deps, redeem, request } = await setup();
    const narrower = { ...deps, grantRequestOf: () => ({ ...request, periodAmount: AMOUNT / 2n }) };
    expect(await payScheduleNow(schedule(key.address), narrower)).toEqual({ tone: "negative", text: GRANT_MISMATCH_MESSAGE });
    expect(redeem).not.toHaveBeenCalled();
  });

  it("pays a permission the app did not request through a simulated send from the key", async () => {
    const { key, deps, redeem, redeemRaw } = await setup({ grantRequestOf: () => undefined });
    const message = await payScheduleNow(schedule(key.address), deps);
    expect(message.tone).toBe("positive");
    expect(redeem).not.toHaveBeenCalled();
    expect(redeemRaw).toHaveBeenCalledWith(expect.objectContaining({ delegationManager: FW.delegationManager, context: "0x1234" }));
  });

  it("refuses without this browser's app key, and without enough ETH for the fee", async () => {
    const { deps, redeem } = await setup();
    expect(await payScheduleNow(schedule(KEY), deps)).toEqual({ tone: "negative", text: APP_KEY_MISSING_MESSAGE });
    const { key, deps: poor } = await setup({ redeemer: { redeem, balance: async () => 0n, gasPrice: async () => GWEI } });
    const message = await payScheduleNow(schedule(key.address), poor);
    expect(message.text).toBe(
      "The key has 0 ETH, but one payment can cost up to about 0.001 ETH in network fees, so nothing was sent. Send it a little ETH in Settings, Automatic payments, then try again.",
    );
    expect(redeem).not.toHaveBeenCalled();
  });

  it("explains a refusal in plain words", async () => {
    const { key, deps } = await setup({}, { status: "refused", reason: "NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded" });
    expect(await payScheduleNow(schedule(key.address), deps)).toEqual({
      tone: "negative",
      text: refusalMessage("NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded"),
    });
  });

  it("does not pass on the text of an error thrown while paying", async () => {
    const { key, deps } = await setup({ grantRequestOf: () => undefined, redeemRaw: async () => Promise.reject(new Error("<b>node says no</b>")) });
    const message = await payScheduleNow(schedule(key.address), deps);
    expect(message.tone).toBe("negative");
    expect(message.text).not.toContain("node says no");
  });

  it("pays what a stream released and has not paid yet", async () => {
    const rate = 1_000n;
    const streamTerms = `0x${word(0)}${word(AMOUNT)}${word(rate)}${word(START)}` as Hex;
    const { key, deps, redeemRaw } = await setup({ streamSpent: async () => 40_000n });
    const leaf: DecodedDelegation = { ...periodicLeaf(key.address), caveats: [{ enforcer: PAYEE, terms: streamTerms, args: "0x" }] };
    const stream = schedule(key.address, { feature: "stream_payment" }, { kind: "stream", amountPerSecond: rate, periodSeconds: null, delegations: [leaf] });
    await payScheduleNow(stream, deps);
    // 100 seconds at 1,000 per second, minus 40,000 already paid.
    expect(redeemRaw).toHaveBeenCalledWith(expect.objectContaining({ execution: expect.objectContaining({ value: 60_000n }) }));
    const { deps: paidUp } = await setup({ streamSpent: async () => 100_000n });
    expect(await payScheduleNow(stream, { ...paidUp, keys: deps.keys })).toEqual({ tone: "caution", text: NOTHING_RELEASED_MESSAGE });
  });

  it("Pay now redeems through the ticket from this browser's key, whatever the delegate says, and asks for room for its larger fee", async () => {
    const { deps, redeem, redeemRaw } = await setup({ grantRequestOf: () => undefined });
    expect((await payScheduleNow(ticketRow("active"), deps)).tone).toBe("positive");
    expect(redeem).not.toHaveBeenCalled();
    expect(redeemRaw).toHaveBeenCalledWith(expect.objectContaining({ context: "0x1234", execution: expect.objectContaining({ target: PAYEE, value: AMOUNT }) }));
    const { deps: poor } = await setup({ grantRequestOf: () => undefined, redeemer: { redeem, balance: async () => 1_200_000n * GWEI, gasPrice: async () => GWEI } });
    expect((await payScheduleNow(ticketRow("active"), poor)).text).toContain("about 0.0013 ETH");
  });
});

describe("a ticket inside a spend limit", () => {

  it("is paid with Pay now and cancelled instead of revoked, while it can still pay", () => {
    expect(canPayNow(ticketRow("active"))).toBe(true);
    expect(canCancelTicket(ticketRow("active"))).toBe(true);
    expect(canCancelTicket(ticketRow("not_started"))).toBe(true);
    expect(canRevoke(ticketRow("active"))).toBe(false);
    for (const status of ["paid", "revoked", "expired", "unknown"] as const) {
      expect(canPayNow(ticketRow(status))).toBe(false);
      expect(canCancelTicket(ticketRow(status))).toBe(false);
    }
  });

});

describe("Copy claim link", () => {
  const schedule = (status: ScheduleView["status"], claimLink?: string) => ({ status, ...(claimLink ? { claimLink } : {}) }) as ScheduleView;

  it("is shown only while the permission can still pay", () => {
    expect(canShareClaimLink(schedule("active", "https://app.example/#t=x"))).toBe(true);
    expect(canShareClaimLink(schedule("not_started", "https://app.example/#t=x"))).toBe(true);
    for (const status of ["revoked", "expired", "unknown"] as const) expect(canShareClaimLink(schedule(status, "https://app.example/#t=x"))).toBe(false);
    expect(canShareClaimLink(schedule("active"))).toBe(false);
  });
});
