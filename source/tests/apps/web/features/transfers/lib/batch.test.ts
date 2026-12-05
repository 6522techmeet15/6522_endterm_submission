import { describe, expect, it } from "vitest";
import type { TransferReview } from "../../../../../../packages/core/controller/access-controller.js";
import type { IntentField } from "../../../../../../packages/core/intent/layer.js";
import { documentGroup, groupReady, groupTickFields, membersAsking, heldForUser, groupable, queuedIds, turnGroup } from "@/features/transfers/lib/batch";
import { group, noTicksFor, payment, PRIYA } from "../../../fixtures";

describe("groupable: payments that could go into one group", () => {
  it("offers only waiting transfers that could be approved, more than ten too (sent in parts)", () => {
    const reviews = [
      payment("a"),
      payment("b", { kind: "uniswap_swap" }),
      payment("c", { canProceed: false }),
      payment("d", { state: "submitted" }),
      ...Array.from({ length: 12 }, (_, i) => payment(`n${i}`)),
    ];
    const picked = groupable(reviews).map((r) => r.proposalId);
    expect(picked).toHaveLength(13);
    expect(picked).not.toContain("b");
    expect(picked).not.toContain("c");
    expect(picked).not.toContain("d");
  });
});

describe("turnGroup: one chat turn's payments", () => {
  it("takes this turn's waiting transfers, even ones still waiting for a tick or the first-payment wait", () => {
    const reviews = [payment("a"), payment("b", { canProceed: false }), payment("c"), payment("old")];
    expect(turnGroup(reviews, ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });
  it("leaves out failed checks, swaps, paid ones and other turns, and needs at least two", () => {
    const reviews = [
      payment("a"),
      payment("f", { checks: [{ id: "sufficient_balance", status: "fail", message: "x" }] } as never),
      payment("s", { kind: "uniswap_swap" }),
      payment("p", { state: "confirmed" }),
      payment("other"),
    ];
    expect(turnGroup(reviews, ["a", "f", "s", "p"])).toEqual([]);
  });
});

describe("group readiness and document groups", () => {
  const doc = [
    { field: "recipient", prompt: "The recipient comes from a document I shared." },
    { field: "amount", prompt: "The amount comes from a document I shared." },
  ] as TransferReview["requiredConfirmations"];
  const ticksFrom = (given: Record<string, IntentField[]>) => (id: string) => new Set<IntentField>(given[id] ?? []);

  it("Send together needs the controller's yes and each payment's own ticks", () => {
    const needsTick = group({ members: [payment("a", { requiredConfirmations: [{ field: "amount", prompt: "Confirm 0.1 ETH" }] }), payment("b")] });
    expect(groupReady(needsTick, noTicksFor)).toBe(false);
    expect(groupReady(needsTick, ticksFrom({ a: ["amount"] }))).toBe(true);
    expect(groupReady(group({ canProceed: false }), noTicksFor)).toBe(false);
  });

  it("a group asks once per value (recipients first), and each value's tick covers every payment that asks for it", () => {
    const g = group({ members: [payment("a", { requiredConfirmations: doc }), payment("b", { recipient: PRIYA, requiredConfirmations: doc })] });
    expect(documentGroup(g)).toBe(true);
    expect(groupTickFields(g)).toEqual(["recipient", "amount"]);
    expect(membersAsking(g, "amount")).toEqual(["a", "b"]);
    expect(groupReady(g, ticksFrom({ a: ["recipient"], b: ["recipient"] }))).toBe(false);
    expect(groupReady(g, ticksFrom({ a: ["recipient", "amount"], b: ["recipient", "amount"] }))).toBe(true);
    const mixed = group({ members: [payment("a", { requiredConfirmations: doc }), payment("b")] });
    expect(membersAsking(mixed, "recipient")).toEqual(["a"]);
    expect(documentGroup(group({ members: [payment("a", { requiredConfirmations: doc }), payment("b")] }))).toBe(false);
  });

  it("finds the automatic payments held for the user's answer", () => {
    const held = (id: string) => payment(id, { state: "auto_authorised", execution: { mode: "automatic", reasons: [], checks: [], heldForUser: "refused" } } as Partial<TransferReview>);
    expect(heldForUser([held("a"), held("b"), payment("c", { state: "auto_authorised" })]).map((r) => r.proposalId)).toEqual(["a", "b"]);
    expect(heldForUser([payment("c")])).toEqual([]);
  });
});

describe("unticked payments (#410)", () => {
  const feasible = (balance: string) =>
    group({
      canProceed: false,
      checks: [{ id: "batch_eth_total", status: "fail", message: "short" }],
      feasibility: { rows: [{ id: "a", spends: [{ asset: "ETH", amount: "60" }] }, { id: "b", spends: [{ asset: "ETH", amount: "60" }] }], balances: { ETH: balance }, feeWei: "10", assets: { ETH: { label: "ETH", decimals: 0 } } },
    });

  it("Send for the ticked payments follows the shared feasibility rules, not the whole group's checks", () => {
    expect(groupReady(feasible("100"), noTicksFor)).toBe(false);
    expect(groupReady(feasible("100"), noTicksFor, new Set(["b"]))).toBe(true);
    expect(groupReady(feasible("50"), noTicksFor, new Set(["b"]))).toBe(false);
    expect(groupReady(feasible("100"), noTicksFor, new Set(["a", "b"]))).toBe(false);
  });

  it("hides the payments that wait for a later part of an open request", () => {
    const req = (state: "open" | "stopped") => group({ request: { requestId: "r", page: 1, pages: 2, queuedIds: ["x", "y"], total: 4, state } });
    expect(queuedIds([req("open")])).toEqual(["x", "y"]);
    expect(queuedIds([req("stopped")])).toEqual([]);
  });
});
