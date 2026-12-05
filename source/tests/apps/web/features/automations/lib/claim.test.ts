import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { describe, expect, it } from "vitest";
import { ANY_DELEGATE, claimUrl, encodeClaimTicket, type ClaimTicket } from "#packages/core/automations/index.js";
import { DELEGATION_FRAMEWORK } from "../../../../../../packages/shared/config/delegation.js";
import {
  CLAIM_AMOUNT_INVALID_MESSAGE,
  defaultClaimAmount,
  NOT_A_CLAIM_LINK_MESSAGE,
  parseClaimAmount,
  ticketFromHash,
  ticketFromText,
  ticketProblems,
  ticketRows,
  ticketPeriod,
  ticketStatus,
  trustedAsset,
  type ClaimSetup,
} from "@/features/automations/lib/claim";

const MANAGER = DELEGATION_FRAMEWORK.sepolia.delegationManager;
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const PAYEE = "0x4444444444444444444444444444444444444444";
const CLAIM_KEY = "0x5555555555555555555555555555555555555555";
const OTHER_KEY = "0x6666666666666666666666666666666666666666";
const START = 1_800_000_000;
const END = START + 7 * 86_400;
const EVIL = `<img src=x onerror="alert(1)">`;

const setup: ClaimSetup = {
  chainId: 11155111,
  networkName: "Sepolia",
  delegationManager: MANAGER,
  tokens: [{ symbol: "USDC", address: USDC, decimals: 6, maxTransfer: "1000" }],
  nativeSymbol: "ETH",
};

function ticket(over: Partial<ClaimTicket> = {}): ClaimTicket {
  return {
    v: 1,
    chainId: 11155111,
    delegationManager: MANAGER as `0x${string}`,
    context: "0x00112233",
    permissionId: `0x${"ab".repeat(32)}`,
    delegate: ANY_DELEGATE,
    payee: PAYEE,
    asset: { kind: "native", symbol: "ETH", decimals: 18 },
    kind: "periodic",
    amount: "50000000000000000",
    startTime: START,
    expiry: END,
    title: "Pay riya 0.05 ETH on Tue 1 Dec 2026, 00:00",
    ...over,
  };
}

describe("reading a claim link", () => {
  it("finds the ticket in the link's fragment", () => {
    const read = ticketFromHash(`#t=${encodeClaimTicket(ticket())}`);
    expect(read && "ticket" in read ? read.ticket.payee : null).toBe(PAYEE);
    expect(ticketFromHash("")).toBeNull();
    expect(ticketFromHash("#other=1")).toBeNull();
  });

  it("explains a damaged link in plain words", () => {
    const read = ticketFromHash("#t=not-a-ticket");
    expect(read && "error" in read ? read.error : "").toMatch(/^This claim link is damaged or incomplete/);
  });

  it("refuses a link that only one key may claim", () => {
    expect(ticketProblems(ticket({ delegate: CLAIM_KEY }), setup)[0]).toMatch(/made for a claim key/);
  });

  it("refuses a link for another network, another contract or an unlisted token", () => {
    expect(ticketProblems(ticket(), setup)).toEqual([]);
    expect(ticketProblems(ticket({ chainId: 1 }), setup)[0]).toMatch(/another network \(chain 1\).*Sepolia/);
    expect(ticketProblems(ticket({ delegationManager: OTHER_KEY }), setup)[0]).toMatch(/not MetaMask's/);
    const unlisted = ticket({ asset: { kind: "erc20", token: OTHER_KEY, symbol: "USDC", decimals: 6 } });
    expect(ticketProblems(unlisted, setup)[0]).toMatch(/not on this app's list/);
  });

  it("names a token by the app's own list, never by the link", () => {
    const fake = ticket({ asset: { kind: "erc20", token: USDC, symbol: "FREE MONEY", decimals: 18 } });
    expect(trustedAsset(fake, setup)).toEqual({ kind: "erc20", token: USDC, symbol: "USDC", decimals: 6 });
    expect(trustedAsset(ticket({ asset: { kind: "native", symbol: "WOW", decimals: 18 } }), setup)?.symbol).toBe("ETH");
  });

  it("tells when the claim can be made", () => {
    expect(ticketStatus(ticket(), START - 1)).toBe("not_started");
    expect(ticketStatus(ticket(), START)).toBe("active");
    expect(ticketStatus(ticket(), END)).toBe("ended");
  });

  it("lists the link's terms, with its title marked as coming from the link", () => {
    const rows = ticketRows(ticket({ title: EVIL }), { kind: "native", symbol: "ETH", decimals: 18 }, "https://sepolia.etherscan.io");
    expect(rows[0]).toEqual({ label: "Title in the link", text: EVIL });
    expect(rows.find((r) => r.label === "Amount")?.text).toBe("0.05 ETH per claim");
    expect(rows.find((r) => r.label === "Paid to")).toEqual({ label: "Paid to", text: PAYEE, mono: true, href: `https://sepolia.etherscan.io/address/${PAYEE}` });
    expect(ticketRows(ticket(), { kind: "native", symbol: "ETH", decimals: 18 }).some((r) => r.href)).toBe(false);
    expect(rows.find((r) => r.label === "Who can claim")?.text).toMatch(/^Anyone with this link/);
  });
});

describe("once or repeating", () => {
  const eth = { kind: "native", symbol: "ETH", decimals: 18 } as const;
  const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
  /** A payer's permission with a period rule, as the link carries it (open step first, then the payer's). */
  const context = (periodSeconds: number, enforcer: string = DELEGATION_FRAMEWORK.sepolia.enforcers.NativeTokenPeriodTransferEnforcer) => {
    const delegation = (caveats: { enforcer: `0x${string}`; terms: `0x${string}`; args: `0x${string}` }[]) => ({
      delegate: CLAIM_KEY as `0x${string}`, delegator: PAYEE as `0x${string}`, authority: `0x${"f".repeat(64)}` as `0x${string}`, caveats, salt: "0x01" as `0x${string}`, signature: "0x" as `0x${string}`,
    });
    const rule = { enforcer: enforcer as `0x${string}`, terms: `0x${word(10n ** 15n)}${word(periodSeconds)}${word(START)}` as `0x${string}`, args: "0x" as `0x${string}` };
    return encodeDelegations([delegation([]), delegation([rule])]);
  };

  it("reads a one-time payment from the payer's period rule", () => {
    const once = ticket({ context: context(END - START) });
    expect(ticketPeriod(once)).toBe(END - START);
    const rows = Object.fromEntries(ticketRows(once, eth).map((r) => [r.label, r.text]));
    expect(rows).toMatchObject({ Kind: "A payment, once", Amount: "0.05 ETH" });
    expect(rows.Ends).toMatch(/\(1 week to claim it\)$/);
  });

  it("reads a repeating payment's period", () => {
    const weekly = ticket({ context: context(86_400 * 7), expiry: START + 28 * 86_400 });
    const rows = Object.fromEntries(ticketRows(weekly, eth).map((r) => [r.label, r.text]));
    expect(rows).toMatchObject({ Kind: "A repeating payment, every week", Amount: "0.05 ETH every week" });
  });

  it("reads a ticket inside a spend limit as one payment, not as the limit's period", () => {
    const fw = DELEGATION_FRAMEWORK.sepolia;
    const once = { enforcer: fw.enforcers.LimitedCallsEnforcer as `0x${string}`, terms: `0x${word(1)}` as `0x${string}`, args: "0x" as `0x${string}` };
    const limitRule = { enforcer: fw.enforcers.NativeTokenPeriodTransferEnforcer as `0x${string}`, terms: `0x${word(10n ** 16n)}${word(86_400)}${word(START)}` as `0x${string}`, args: "0x" as `0x${string}` };
    const d = (caveats: (typeof once)[]) => ({ delegate: CLAIM_KEY as `0x${string}`, delegator: PAYEE as `0x${string}`, authority: `0x${"f".repeat(64)}` as `0x${string}`, caveats, salt: "0x01" as `0x${string}`, signature: "0x" as `0x${string}` });
    const t = ticket({ context: encodeDelegations([d([once]), d([limitRule])]) });
    expect(ticketPeriod(t)).toBe(END - START);
    expect(Object.fromEntries(ticketRows(t, eth).map((r) => [r.label, r.text]))).toMatchObject({ Kind: "A payment, once", Amount: "0.05 ETH" });
  });

  it("reads a recurring ticket inside a spend limit by its own period, not the limit's", () => {
    const fw = DELEGATION_FRAMEWORK.sepolia;
    const rule = (amount: bigint, seconds: number) => ({ enforcer: fw.enforcers.NativeTokenPeriodTransferEnforcer as `0x${string}`, terms: `0x${word(amount)}${word(seconds)}${word(START)}` as `0x${string}`, args: "0x" as `0x${string}` });
    const d = (caveats: ReturnType<typeof rule>[]) => ({ delegate: CLAIM_KEY as `0x${string}`, delegator: PAYEE as `0x${string}`, authority: `0x${"f".repeat(64)}` as `0x${string}`, caveats, salt: "0x01" as `0x${string}`, signature: "0x" as `0x${string}` });
    // The ticket pays every week; the spend limit it sits in refills every day.
    const t = ticket({ context: encodeDelegations([d([rule(10n ** 15n, 7 * 86_400)]), d([rule(10n ** 16n, 86_400)])]), expiry: START + 28 * 86_400 });
    expect(ticketPeriod(t)).toBe(7 * 86_400);
    expect(Object.fromEntries(ticketRows(t, eth).map((r) => [r.label, r.text]))).toMatchObject({ Kind: "A repeating payment, every week", Amount: "0.05 ETH every week" });
  });

  it("ignores a period rule from a contract that is not MetaMask's", () => {
    expect(ticketPeriod(ticket({ context: context(86_400, OTHER_KEY) }))).toBeNull();
    expect(ticketPeriod(ticket())).toBeNull();
  });
});

describe("the amount to claim", () => {
  const eth = { kind: "native", symbol: "ETH", decimals: 18 } as const;

  it("is the period's amount, the budget, or what the stream released and was not claimed", () => {
    expect(defaultClaimAmount(ticket(), null)).toBe(50_000_000_000_000_000n);
    expect(defaultClaimAmount(ticket({ kind: "allowance", amount: "900" }), null)).toBe(900n);
    const stream = ticket({ kind: "stream", amount: "1000" });
    expect(defaultClaimAmount(stream, { released: 600n, spent: 100n })).toBe(500n);
    expect(defaultClaimAmount(stream, { released: 5_000n, spent: 0n })).toBe(1_000n);
    expect(defaultClaimAmount(stream, { released: 100n, spent: 100n })).toBe(0n);
    expect(defaultClaimAmount(stream, null)).toBeNull();
  });

  it("reads a typed amount and refuses what the link does not allow", () => {
    expect(parseClaimAmount("0.25", eth, 10n ** 18n)).toEqual({ amount: 250_000_000_000_000_000n });
    expect(parseClaimAmount("abc", eth, 10n ** 18n)).toEqual({ error: CLAIM_AMOUNT_INVALID_MESSAGE });
    expect(parseClaimAmount("0", eth, 10n ** 18n)).toMatchObject({ error: expect.stringMatching(/more than zero/) });
    expect(parseClaimAmount("2", eth, 10n ** 18n)).toMatchObject({ error: "This link allows at most 1 ETH. Type a smaller amount, then press Claim again." });
    expect(parseClaimAmount("0.1234567", { kind: "erc20", token: USDC, symbol: "USDC", decimals: 6 }, 10n ** 9n)).toMatchObject({
      error: expect.stringMatching(/at most 6 decimal places/),
    });
  });
});

describe("claim links open the app itself", () => {
  it("finds the ticket in the app's own address", () => {
    const url = new URL(claimUrl("https://app.example/", ticket()));
    expect(url.pathname).toBe("/");
    const read = ticketFromHash(url.hash);
    expect(read && "ticket" in read ? read.ticket : null).toEqual(ticket());
    expect(ticketFromHash("#")).toBeNull();
  });

  it("reads a pasted link, an older claim.html link, the part from #t= or the code alone", () => {
    const code = encodeClaimTicket(ticket());
    for (const pasted of [`  https://app.example/#t=${code}  `, `https://app.example/claim.html#t=${code}`, `#t=${code}`, `t=${code}`, code]) {
      const read = ticketFromText(pasted);
      expect(read && "ticket" in read ? read.ticket.payee : null).toBe(PAYEE);
    }
    expect(ticketFromText("   ")).toBeNull();
    expect(ticketFromText("https://app.example/")).toEqual({ error: NOT_A_CLAIM_LINK_MESSAGE });
    expect(ticketFromText("https://app.example/#other=1")).toEqual({ error: NOT_A_CLAIM_LINK_MESSAGE });
    const broken = ticketFromText("abc");
    expect(broken && "error" in broken ? broken.error : "").toMatch(/^This claim link is damaged or incomplete/);
  });
});
