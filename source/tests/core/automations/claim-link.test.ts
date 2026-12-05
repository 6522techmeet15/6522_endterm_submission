import { describe, expect, it } from "vitest";
import type { Address } from "../../../packages/core/wallet/types.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { claimUrl, decodeClaimTicket, encodeClaimTicket, MAX_CLAIM_TICKET_LENGTH, MAX_CLAIM_TITLE_LENGTH, ticketFromPermission } from "../../../packages/core/automations/claim-link.js";
import { readGrantedPermission } from "../../../packages/core/automations/permission-requests.js";
import { fakeGrantForSpec, TEST_FRAMEWORK } from "./permission-requests.test-helpers.js";
import type { ClaimTicket, GrantedPermissionInfo, PermissionSpec } from "../../../packages/core/automations/types.js";

const USER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const CLAIM_KEY = "0x1111111111111111111111111111111111111111" as Address;
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address;
const START = 1_800_000_000;
const DAY = 86_400;
const TOKENS = new TokenRegistry([{ symbol: "USDC", address: USDC, decimals: 6, maxTransfer: "1000" }]);

const BASE = {
  chainId: 11155111,
  account: USER,
  delegate: CLAIM_KEY,
  startTime: START,
  expiry: START + 7 * DAY,
  payees: [PRIYA],
  justification: "Pay riya 0.05 ETH on Tue 1 Dec 2026.",
};
const scheduled: PermissionSpec = { ...BASE, asset: { kind: "native", symbol: "ETH", decimals: 18 }, kind: "periodic", periodAmount: 5n * 10n ** 16n, periodSeconds: 7 * DAY };
const salary: PermissionSpec = {
  ...BASE,
  asset: { kind: "erc20", token: USDC, symbol: "USDC", decimals: 6 },
  kind: "stream",
  initialAmount: 0n,
  maxAmount: 1_000_000_000n,
  amountPerSecond: 1653n,
};

const permission = (spec: PermissionSpec): GrantedPermissionInfo => readGrantedPermission(fakeGrantForSpec(spec).response, TEST_FRAMEWORK, TOKENS);
const ticketFor = (spec: PermissionSpec, title = "Pay riya 0.05 ETH on Tue 1 Dec 2026, 00:00"): ClaimTicket => {
  const t = ticketFromPermission(permission(spec), title);
  if (!t) throw new Error("expected a ticket");
  return t;
};
/** base64url of any JSON, for hand-made links. */
const link = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

describe("claim tickets", () => {
  it("are made from a granted permission with one recipient", () => {
    const p = permission(scheduled);
    expect(ticketFromPermission(p, "Pay riya")).toEqual({
      v: 1,
      chainId: 11155111,
      delegationManager: TEST_FRAMEWORK.delegationManager,
      context: p.context,
      permissionId: p.permissionId,
      delegate: CLAIM_KEY,
      payee: PRIYA,
      asset: { kind: "native", symbol: "ETH", decimals: 18 },
      kind: "periodic",
      amount: "50000000000000000",
      startTime: START,
      expiry: START + 7 * DAY,
      title: "Pay riya",
    });
    expect(ticketFor(salary)).toMatchObject({ kind: "stream", amount: "1000000000", asset: { kind: "erc20", token: USDC, symbol: "USDC", decimals: 6 } });
  });

  it.each([
    ["two recipients", { payees: [PRIYA, RAHUL] }],
    ["no recipient (anyone may be paid)", { payees: [] }],
    ["an unread kind", { kind: "unknown" }],
    ["an unread asset", { asset: { kind: "unknown" } }],
    ["no amount", { amount: null }],
    ["no end date", { expiry: null }],
  ])("are not made for a permission with %s", (_name, over) => {
    expect(ticketFromPermission({ ...permission(scheduled), ...over } as GrantedPermissionInfo, "Pay riya")).toBeNull();
  });

  it("use 0 for a permission without a start time", () => {
    expect(ticketFromPermission({ ...permission(scheduled), startTime: null }, "Pay riya")?.startTime).toBe(0);
  });

  it("carry a plain, short title", () => {
    expect(ticketFromPermission(permission(scheduled), "  Pay\u0007 riya\n\n0.05 ETH‮ ")?.title).toBe("Pay riya 0.05 ETH‮");
    const long = ticketFromPermission(permission(scheduled), `${"x".repeat(196)}\u{1F600}${"y".repeat(50)}`)?.title ?? "";
    expect(long.length).toBeLessThanOrEqual(MAX_CLAIM_TITLE_LENGTH);
    expect(long.endsWith("...")).toBe(true);
    expect(long).not.toMatch(/[\uD800-\uDBFF]\.\.\.$/);
  });
});

describe("encodeClaimTicket / decodeClaimTicket", () => {
  it.each([
    ["ETH", scheduled],
    ["token stream", salary],
  ])("round-trips a %s ticket through base64url without padding", (_name, spec) => {
    const t = ticketFor(spec);
    const encoded = encodeClaimTicket(t);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))).toEqual(t);
    expect(decodeClaimTicket(encoded)).toEqual(t);
    expect(encodeClaimTicket(decodeClaimTicket(encoded))).toBe(encoded);
    expect(Object.isFrozen(decodeClaimTicket(encoded))).toBe(true);
  });

  it("keeps non-ASCII titles intact", () => {
    const t = { ...ticketFor(scheduled), title: "Pocket money for Anaïs \u{1F600}" };
    expect(decodeClaimTicket(encodeClaimTicket(t)).title).toBe(t.title);
  });

  it("refuses to make a link a claim page would refuse", () => {
    const t = ticketFor(scheduled);
    for (const bad of [{ ...t, amount: "-1" }, { ...t, payee: "0x12" }, { ...t, expiry: t.startTime }]) {
      expect(() => encodeClaimTicket(bad as ClaimTicket)).toThrow(AccessLayerError);
    }
    expect(() => encodeClaimTicket({ ...t, context: `0x${"ab".repeat(MAX_CLAIM_TICKET_LENGTH)}` })).toThrow(/Use Pay now in Activity instead/);
  });

  const good = () => JSON.parse(JSON.stringify(ticketFor(salary))) as Record<string, unknown>;
  const asset = (over: Record<string, unknown>) => link({ ...good(), asset: { kind: "erc20", token: USDC, symbol: "USDC", decimals: 6, ...over } });

  it("accepts the hand-made link of a good ticket", () => {
    expect(decodeClaimTicket(link(good()))).toEqual(good());
    expect(decodeClaimTicket(asset({}))).toEqual(good());
  });

  it.each([
    ["an empty link", ""],
    ["characters outside base64url", "abc$def"],
    ["padding", `${link(good())}=`],
    ["an impossible length", "a"],
    ["bytes that are not text", Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url")],
    ["text that is not JSON", Buffer.from("not json").toString("base64url")],
    ["a list", link([good()])],
    ["null", link(null)],
    ["an extra field", link({ ...good(), key: "0x01" })],
    ["a missing field", link({ ...good(), payee: undefined })],
    ["version 0", link({ ...good(), v: 0 })],
    ["an address with a bad checksum", link({ ...good(), payee: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293Bc" })],
    ["a short address", link({ ...good(), delegate: "0x1111" })],
    ["an odd-length context", link({ ...good(), context: "0x123" })],
    ["an empty context", link({ ...good(), context: "0x" })],
    ["a short permission id", link({ ...good(), permissionId: "0x1234" })],
    ["a zero amount", link({ ...good(), amount: "0" })],
    ["an amount with a leading zero", link({ ...good(), amount: "01" })],
    ["a decimal amount", link({ ...good(), amount: "1.5" })],
    ["an amount as a number", link({ ...good(), amount: 1000 })],
    ["an amount above 2^256 - 1", link({ ...good(), amount: (1n << 256n).toString() })],
    ["a start time with a fraction", link({ ...good(), startTime: 1.5 })],
    ["a negative start time", link({ ...good(), startTime: -1 })],
    ["an end before the start", link({ ...good(), expiry: START - 1 })],
    ["an unknown kind", link({ ...good(), kind: "anything" })],
    ["a chain ID as text", link({ ...good(), chainId: "11155111" })],
    ["a chain ID of 0", link({ ...good(), chainId: 0 })],
    ["ETH with 6 decimals", link({ ...good(), asset: { kind: "native", symbol: "ETH", decimals: 6 } })],
    ["a token without an address", asset({ token: undefined })],
    ["a token with 77 decimals", asset({ decimals: 77 })],
    ["a symbol with a control character", asset({ symbol: "US\u0007DC" })],
    ["an empty symbol", asset({ symbol: "" })],
    ["a title with a control character", link({ ...good(), title: "Pay\u001b[31m riya" })],
    ["a title that is too long", link({ ...good(), title: "x".repeat(MAX_CLAIM_TITLE_LENGTH + 1) })],
    ["a link longer than the limit", "A".repeat(MAX_CLAIM_TICKET_LENGTH + 4)],
  ])("refuses %s, in plain words", (_name, encoded) => {
    let error: unknown;
    try {
      decodeClaimTicket(encoded);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AccessLayerError);
    expect(error).toMatchObject({
      code: "INVALID_ARGUMENTS",
      message:
        "This claim link is damaged or incomplete, so nothing can be claimed with it. Ask the payer to copy the link from the app again and send it to you.",
    });
  });

  it("says when a link comes from a newer version of the app", () => {
    expect(() => decodeClaimTicket(link({ ...good(), v: 2, extra: true }))).toThrow(
      "This claim link was made by a newer version of the app. Reload the app, then open the link again.",
    );
  });

  it("refuses a value that is not text at all", () => {
    expect(() => decodeClaimTicket(42 as unknown as string)).toThrow(AccessLayerError);
  });

  it("accepts lower-case addresses and returns them checksummed", () => {
    const t = good();
    const decoded = decodeClaimTicket(link({ ...t, payee: PRIYA.toLowerCase(), delegate: CLAIM_KEY.toLowerCase() }));
    expect(decoded.payee).toBe(PRIYA);
    expect(decoded.delegate).toBe(CLAIM_KEY);
  });
});

describe("claimUrl", () => {
  it("puts the ticket in the fragment of the app's own address (its folder, which serves index.html)", () => {
    const t = ticketFor(scheduled);
    const encoded = encodeClaimTicket(t);
    expect(claimUrl("https://app.example/", t)).toBe(`https://app.example/#t=${encoded}`);
    expect(claimUrl("./", t)).toBe(`./#t=${encoded}`);
    expect(claimUrl("https://app.example/wallet", t)).toBe(`https://app.example/wallet/#t=${encoded}`);
    expect(claimUrl("", t)).toBe(`#t=${encoded}`);
    const url = new URL(claimUrl("https://app.example/wallet/", t));
    expect(url.pathname).toBe("/wallet/");
    expect(url.href).not.toContain("claim.html");
    expect(decodeClaimTicket(url.hash.replace(/^#t=/, ""))).toEqual(t);
  });
});
