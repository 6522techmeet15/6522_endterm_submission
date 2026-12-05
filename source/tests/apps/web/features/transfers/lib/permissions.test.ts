import { parseEther } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { Grant } from "../../../../../../packages/core/permissions/index.js";
import { DELEGATION_FRAMEWORK, delegationDesignator } from "../../../../../../packages/shared/config/delegation.js";
import type { StoredGrant } from "@/features/transfers/lib/automation";
import { accountKind, amountText, errorText, grantStatus, grantsForMissingKey, gasForPayments, parseAmount, parseGasAmount, paymentsCovered, periodName, PermissionsModel } from "@/features/transfers/lib/permissions";
import { NETWORK } from "@/lib/config";
import { grantFromCaveats } from "../../../../../core/automations/permission-requests.test-helpers.js";

const FW = DELEGATION_FRAMEWORK[NETWORK.key]!;
const KEY = "0x00000000000000000000000000000000000000b0";
const PAYEE = "0x00000000000000000000000000000000000000c1";
const stored = (expiry: number, payees: readonly string[] = [PAYEE]) => ({ grant: { expiry, sessionAccount: KEY, payees } as unknown as Grant }) as StoredGrant;
const chain = (over: object = {}) => ({ revoked: false, paused: false, available: 1n, accountUpgraded: true, accountCode: "0x" as const, codeMismatches: [], ...over });

describe("permissions helpers", () => {
  it("reads and writes ETH amounts and names periods", () => {
    expect(parseAmount({ kind: "native" }, " 0.01 ")).toBe(parseEther("0.01"));
    expect(amountText({ kind: "native" }, parseEther("0.5"))).toBe("0.5 ETH");
    expect([periodName(86400), periodName(604800), periodName(3600)]).toEqual(["day", "week", "3600 s"]);
  });

  it("tells a MetaMask smart account from a plain or foreign-delegated one", () => {
    expect(accountKind(null, FW)).toBe("unknown");
    expect(accountKind("0x", FW)).toBe("plain");
    expect(accountKind(delegationDesignator(FW.statelessDelegator) as `0x${string}`, FW)).toBe("smart");
    expect(accountKind(`0xef0100${"1".repeat(40)}`, FW)).toBe("other-delegate");
  });

  it("shows a permission as active only when the chain, the account and this browser's key all agree", () => {
    const now = 1_000;
    expect(grantStatus(stored(now - 1), chain(), KEY, now).label).toBe("Ended");
    expect(grantStatus(stored(now + 1), undefined, KEY, now).label).toBe("Checking…");
    expect(grantStatus(stored(now + 1), chain({ revoked: true }), KEY, now).label).toBe("Revoked");
    expect(grantStatus(stored(now + 1), chain({ codeMismatches: ["0x1"] }), KEY, now).tone).toBe("negative");
    expect(grantStatus(stored(now + 1), chain({ accountUpgraded: false }), KEY, now).label).toBe("Account not upgraded");
    expect(grantStatus(stored(now + 1), chain(), null, now).label).toBe("Other key");
    expect(grantStatus(stored(now + 1), chain(), KEY.toUpperCase().replace("0X", "0x"), now)).toEqual({ label: "Active", tone: "positive" });
  });

  it("never shows a permission saved without recipients as active: the app does not use it and it should be revoked", () => {
    const now = 1_000;
    expect(grantStatus(stored(now + 1, []), chain(), KEY, now)).toEqual({ label: "Any recipient: not used, revoke it", tone: "negative" });
    expect(grantStatus(stored(now + 1, []), chain({ revoked: true }), KEY, now).label).toBe("Revoked");
  });

  it("finds live permissions whose session key this browser does not have, and nothing that ended, was revoked or is unchecked", () => {
    const now = 1_000;
    const g = (expiry: number, hash: string) => ({ grant: { expiry, sessionAccount: KEY, delegationHash: hash, payees: [PAYEE] } as unknown as Grant }) as StoredGrant;
    const [live, ended, revoked, unchecked] = [g(now + 1, "0x01"), g(now - 1, "0x02"), g(now + 1, "0x03"), g(now + 1, "0x04")];
    const state = new Map([["0x01", chain()], ["0x02", chain()], ["0x03", chain({ revoked: true })]]);
    const all = [live, ended, revoked, unchecked];
    expect(grantsForMissingKey(all, state, KEY, now)).toEqual([]);
    expect(grantsForMissingKey(all, state, null, now)).toEqual([live]);
    expect(grantsForMissingKey(all, state, "0x00000000000000000000000000000000000000c0", now)).toEqual([live]);
  });

  it("turns a MetaMask refusal into plain words and strips control characters", () => {
    expect(errorText({ code: 4001, message: "User rejected" })).toBe("You declined in MetaMask.");
    expect(errorText(new Error("bad\nline"))).toBe("bad line");
  });
});

describe("PermissionsModel: sends from the user's account only on the app's network (#404)", () => {
  const USER = "0x0000000000000000000000000000000000000a11" as const;
  const KEY = "0x00000000000000000000000000000000000000b0" as const;

  function model(walletChainId: number) {
    const sent: Record<string, unknown>[] = [];
    const provider = {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        if (method === "eth_chainId") return `0x${walletChainId.toString(16)}`;
        if (method === "eth_getCode") return delegationDesignator(FW.statelessDelegator);
        if (method === "eth_sendTransaction") {
          sent.push(params![0] as Record<string, unknown>);
          return `0x${"ab".repeat(32)}`;
        }
        throw new Error(`unexpected ${method}`);
      },
    };
    const m = new PermissionsModel({
      provider,
      redeemer: { balance: async () => 1n, gasPrice: async () => 1n, state: async () => ({ revoked: true }) } as never,
      keys: {} as never,
      framework: FW,
      storage: null,
    });
    m.account = USER;
    m.session = { address: KEY } as never;
    m.sessionBalance = 0n;
    return { m, sent };
  }

  it("refuses the gas top-up when MetaMask is on another network: nothing is sent", async () => {
    const { m, sent } = model(NETWORK.chainId === 1 ? 5 : 1);
    await expect(m.fund()).rejects.toThrow(/another network than the app, so nothing was sent/);
    expect(sent).toEqual([]);
  });

  it("on the app's network the top-up is sent, with the chain ID for MetaMask to check", async () => {
    const { m, sent } = model(NETWORK.chainId);
    vi.useFakeTimers();
    try {
      const done = m.fund();
      await vi.runAllTimersAsync();
      expect(await done).toBe("Gas money arrived.");
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toEqual([{ from: USER, to: KEY, value: `0x${parseEther("0.005").toString(16)}`, chainId: `0x${NETWORK.chainId.toString(16)}` }]);
  });

  const toRevoke = (): StoredGrant => {
    const { raw } = grantFromCaveats({ account: USER, delegate: KEY, caveats: [], chainId: NETWORK.chainId, framework: FW });
    return { grant: { context: raw.context, delegationManager: FW.delegationManager, delegationHash: `0x${"cd".repeat(32)}` } } as unknown as StoredGrant;
  };

  it("refuses the revocation when MetaMask is on another network: nothing is sent", async () => {
    const { m, sent } = model(NETWORK.chainId === 1 ? 5 : 1);
    await expect(m.revoke(toRevoke())).rejects.toThrow(/another network than the app, so nothing was sent/);
    expect(sent).toEqual([]);
  });

  it("on the app's network the revocation is sent to the delegation manager, with the chain ID", async () => {
    const { m, sent } = model(NETWORK.chainId);
    vi.useFakeTimers();
    try {
      const done = m.revoke(toRevoke());
      await vi.runAllTimersAsync();
      expect(await done).toBe("Permission revoked.");
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: USER, to: FW.delegationManager, chainId: `0x${NETWORK.chainId.toString(16)}` });
    expect(sent[0]!.data).toMatch(/^0x[0-9a-f]+$/);
  });

  it("a wallet that cannot say its network: nothing is sent", async () => {
    const sent: Record<string, unknown>[] = [];
    const failing = new PermissionsModel({
      provider: { request: async ({ method }: { method: string }) => {
        if (method === "eth_getCode") return delegationDesignator(FW.statelessDelegator);
        if (method === "eth_chainId") throw new Error("wallet locked");
        sent.push({ method });
        return null;
      } },
      redeemer: { balance: async () => 1n, gasPrice: async () => 1n } as never,
      keys: {} as never,
      framework: FW,
      storage: null,
    });
    failing.account = USER;
    failing.session = { address: KEY } as never;
    await expect(failing.fund()).rejects.toThrow("wallet locked");
    expect(sent).toEqual([]);
  });
});

describe("paymentsCovered: how many automatic payments the key's gas money pays for", () => {
  it("counts whole payments at the per-payment fee", () => {
    expect(paymentsCovered(5n * 10n ** 15n, 10n ** 15n)).toBe(5);
    expect(paymentsCovered(10n ** 15n - 1n, 10n ** 15n)).toBe(0);
  });

  it("is unknown when the balance or the fee could not be read", () => {
    expect(paymentsCovered(null, 10n ** 15n)).toBeNull();
    expect(paymentsCovered(10n ** 15n, null)).toBeNull();
    expect(paymentsCovered(10n ** 15n, 0n)).toBeNull();
  });
});

describe("gas money the user chooses", () => {
  it("reads a typed ETH amount, and refuses nothing, junk, or more than the cap", () => {
    expect(parseGasAmount(" 0.002 ")).toEqual({ wei: 2n * 10n ** 15n });
    expect(parseGasAmount(".5e-1")).toHaveProperty("problem");
    expect(parseGasAmount("0")).toEqual({ problem: "The amount must be more than 0." });
    expect(parseGasAmount("-1")).toHaveProperty("problem");
    expect(parseGasAmount("0.05")).toEqual({ wei: 5n * 10n ** 16n });
    expect(parseGasAmount("0.0501")).toHaveProperty("problem");
  });

  it("suggests round amounts for a number of payments, never less than they need", () => {
    expect(gasForPayments(10n ** 15n, 3)).toBe(3n * 10n ** 15n);
    expect(gasForPayments(2_130_001n * 10n ** 9n, 1)).toBe(22n * 10n ** 14n);
    expect(gasForPayments(0n, 5)).toBe(0n);
  });

  it("a bad amount sends nothing, not even a network check", async () => {
    const calls: string[] = [];
    const m = new PermissionsModel({
      provider: { request: async ({ method }: { method: string }) => (calls.push(method), null) },
      redeemer: { balance: async () => 1n, gasPrice: async () => 1n } as never,
      keys: {} as never,
      framework: FW,
      storage: null,
    });
    m.account = "0x0000000000000000000000000000000000000a11";
    m.session = { address: KEY } as never;
    await expect(m.fund("5")).rejects.toThrow(/At most 0.05 ETH at a time.*Nothing was sent/);
    expect(calls).toEqual([]);
  });
});
