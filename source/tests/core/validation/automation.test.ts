import { describe, expect, it } from "vitest";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import type { FieldProvenance } from "../../../packages/core/intent/layer.js";
import { automationChecks, ConversationGuard, DEFAULT_AUTOMATION_POLICY, type AutomationInput, type GrantLiveState } from "../../../packages/core/validation/automation.js";
import type { Grant } from "../../../packages/core/permissions/grant.js";

const USER = "0x0000000000000000000000000000000000000a11" as Address;
const SESSION = "0x1111111111111111111111111111111111111111" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const MALLORY = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

const grant: Grant = {
  chainId: 11155111,
  account: USER,
  sessionAccount: SESSION,
  delegationManager: "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Address,
  delegationHash: `0x${"ab".repeat(32)}` as Hex,
  context: "0x" as Hex,
  asset: { kind: "native" },
  periodAmount: 1000n,
  periodSeconds: 86400,
  startTime: NOW_S - 100,
  expiry: NOW_S + 86400,
  periodTerms: "0x" as Hex,
  payees: [RAHUL],
  extraRestrictions: [],
};
const live: GrantLiveState = { revoked: false, paused: false, available: 1000n, accountUpgraded: true, codeMismatches: [], sessionBalance: 10n ** 16n };
const typed: FieldProvenance[] = [
  { field: "recipient", sources: [{ kind: "contact", name: "Rahul", turnId: "t1" }], decision: "ok", label: "Your contact" },
  { field: "amount", sources: [{ kind: "user", turnId: "t1", quote: "100 wei" }], decision: "ok", label: "You typed it" },
];

function input(over: Partial<AutomationInput> = {}): AutomationInput {
  return {
    policy: { ...DEFAULT_AUTOMATION_POLICY, enabled: true },
    guard: new ConversationGuard(),
    kind: "native_transfer",
    tokenListed: false,
    recipientSource: "address_book",
    recipientIsContact: true,
    namedContactConflict: false,
    provenance: typed,
    confirmationsNeeded: 0,
    payment: { asset: { kind: "native" }, to: RAHUL, amount: 100n },
    grant,
    live,
    pendingAmount: 0n,
    identicalPaidHere: false,
    estimatedFee: 10n ** 15n,
    nowMs: NOW_MS,
    ...over,
  };
}

const failed = (over: Partial<AutomationInput>) => automationChecks(input(over)).filter((x) => x.status === "fail").map((x) => x.id);

it("an identical payment paid or started earlier in this chat is not paid automatically again (AU-001)", () => {
  expect(failed({})).toEqual([]);
  expect(failed({ identicalPaidHere: true })).toEqual(["auto_once"]);
});

describe("automationChecks", () => {
  it("passes every rule for a typed amount to a contact inside an active permission", () => {
    const checks = automationChecks(input());
    expect(checks.every((x) => x.status === "pass")).toBe(true);
    expect(checks.map((x) => x.id)).toEqual([
      "auto_enabled",
      "auto_action_kind",
      "auto_recipient",
      "auto_provenance",
      "auto_conversation",
      "auto_rate",
      "auto_once",
      "grant_found",
      "grant_live",
      "grant_code",
      "grant_covers",
      "grant_remaining",
      "session_gas",
    ]);
  });

  const guardWith = (fn: (g: ConversationGuard) => void) => {
    const g = new ConversationGuard();
    fn(g);
    return g;
  };

  it.each<[string, Partial<AutomationInput>, string]>([
    ["automatic payments are off", { policy: DEFAULT_AUTOMATION_POLICY }, "auto_enabled"],
    ["a swap or approval", { kind: "other" }, "auto_action_kind"],
    ["an unlisted token", { kind: "erc20_transfer", tokenListed: false }, "auto_action_kind"],
    ["a typed address that is not a contact", { recipientSource: "literal_address", recipientIsContact: false }, "auto_recipient"],
    ["an amount from a document", { provenance: [typed[0]!, { field: "amount", sources: [{ kind: "document", documentId: "d", field: "total" }], decision: "confirm", label: "From invoice" }] }, "auto_provenance"],
    ["pasted text", { provenance: [typed[0]!, { field: "amount", sources: [{ kind: "pasted", turnId: "t1" }], decision: "confirm", label: "Pasted" }] }, "auto_provenance"],
    ["the assistant's reading of a split", { provenance: [typed[0]!, { field: "amount", sources: [{ kind: "reading", turnId: "t1", quote: "half", workedOut: true }], decision: "ok", label: "Worked out" }] }, "auto_provenance"],
    ["a value found nowhere", { provenance: [typed[0]!, { field: "amount", sources: [], decision: "refuse", label: "Nowhere" }] }, "auto_provenance"],
    ["a card that needs a tick", { confirmationsNeeded: 1 }, "auto_provenance"],
    ["no provenance at all", { provenance: [] }, "auto_provenance"],
    ["a conversation that read outside content", { guard: guardWith((g) => g.taint("a web page")) }, "auto_conversation"],
    ["three refusals in this chat", { guard: guardWith((g) => [1, 2, 3].forEach(() => g.recordRefusal())) }, "auto_conversation"],
    ["five payments this hour", { guard: guardWith((g) => [1, 2, 3, 4, 5].forEach((i) => g.recordPayment(NOW_MS - i * 1000))) }, "auto_rate"],
    ["no permission", { grant: null, live: null }, "grant_found"],
    ["unreadable permission state", { live: null }, "grant_live"],
    ["a revoked permission", { live: { ...live, revoked: true } }, "grant_live"],
    ["a paused DelegationManager", { live: { ...live, paused: true } }, "grant_live"],
    ["an account that is not upgraded", { live: { ...live, accountUpgraded: false } }, "grant_live"],
    ["a permission that has not started", { grant: { ...grant, startTime: NOW_S + 10 } }, "grant_live"],
    ["an ended permission", { grant: { ...grant, expiry: NOW_S } }, "grant_live"],
    ["changed contract code", { live: { ...live, codeMismatches: ["0xdead"] } }, "grant_code"],
    ["a recipient outside the permission", { payment: { asset: { kind: "native" }, to: MALLORY, amount: 1n } }, "grant_covers"],
    ["a token under an ETH permission", { payment: { asset: { kind: "erc20", token: MALLORY }, to: RAHUL, amount: 1n } }, "grant_covers"],
    ["more than is left this period", { live: { ...live, available: 99n } }, "grant_remaining"],
    ["other automatic payments already using the limit", { pendingAmount: 950n }, "grant_remaining"],
    ["a session key without gas money", { live: { ...live, sessionBalance: 0n } }, "session_gas"],
    ["an unknown fee", { estimatedFee: null }, "session_gas"],
  ])("asks the user instead for %s", (_name, over, id) => {
    expect(failed(over)).toContain(id);
  });

  it("a contact's address passes the contact rule even when the model wrote the address, not the name", () => {
    expect(failed({ recipientSource: "literal_address", recipientIsContact: true })).not.toContain("auto_recipient");
    // Resolved from the address book when proposed, but the user has removed that contact since.
    expect(failed({ recipientSource: "address_book", recipientIsContact: false })).toContain("auto_recipient");
  });

  it("an hour later the rate limit frees up again", () => {
    const g = new ConversationGuard();
    for (let i = 0; i < 5; i++) g.recordPayment(NOW_MS - 3_700_000);
    expect(failed({ guard: g })).not.toContain("auto_rate");
  });
});

describe("ConversationGuard", () => {
  it("stays tainted until a new chat, and keeps the first reason", () => {
    const g = new ConversationGuard();
    g.taint("pasted text");
    g.taint("a web page");
    expect(g.taintReason).toBe("pasted text");
    g.reset();
    expect(g.taintReason).toBeNull();
    expect(g.refusals).toBe(0);
  });
});
