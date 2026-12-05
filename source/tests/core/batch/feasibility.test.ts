import { describe, expect, it } from "vitest";
import { checkFeasibility, feasibilityInput, feasibilityView, type FeasibilityInput } from "../../../packages/core/batch/index.js";

const TUSD = "0x700b6a60ce7eaaea56f065753d8dcb9653dbad35";
const eth = (id: string, amount: bigint) => ({ id, spends: [{ asset: "ETH", amount }] });
const tusd = (id: string, amount: bigint) => ({ id, spends: [{ asset: TUSD, amount }] });
const statuses = (input: FeasibilityInput, included?: string[]) => checkFeasibility(input, included ? new Set(included) : undefined).rows.map((r) => r.status);

describe("feasibility: the ticked payments of a group, in order, from a running balance", () => {
  const input: FeasibilityInput = { rows: [eth("a", 40n), eth("b", 40n), tusd("c", 5n), eth("d", 10n)], balances: { ETH: 100n, [TUSD]: 10n }, feeWei: 10n };

  it("takes the fee first, then each payment in order", () => {
    const out = checkFeasibility(input);
    expect(out.rows.map((r) => r.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(out.remaining).toEqual({ ETH: 0n, [TUSD]: 5n });
    expect(out.canSend).toBe(true);
  });

  it("a payment that cannot be paid stops every later one, of any asset", () => {
    const tight = { ...input, balances: { ETH: 80n, [TUSD]: 10n } };
    const out = checkFeasibility(tight);
    expect(out.rows).toEqual([{ id: "a", status: "ok" }, { id: "b", status: "short", asset: "ETH" }, { id: "c", status: "blocked" }, { id: "d", status: "blocked" }]);
    expect(out.canSend).toBe(false);
  });

  it("unticking the short payment lets the later ones through", () => {
    expect(statuses({ ...input, balances: { ETH: 80n, [TUSD]: 10n } }, ["a", "c", "d"])).toEqual(["ok", "left_out", "ok", "ok"]);
  });

  it("unticking an earlier payment frees balance for a later one", () => {
    expect(statuses({ ...input, balances: { ETH: 60n, [TUSD]: 10n } }, ["b", "c", "d"])).toEqual(["left_out", "ok", "ok", "ok"]);
  });

  it("nothing can be sent when the fee is not covered, the fee or a balance is unknown, or nothing is ticked", () => {
    expect(checkFeasibility({ ...input, feeWei: 101n }).feeCovered).toBe(false);
    expect(statuses({ ...input, feeWei: 101n })).toEqual(["blocked", "blocked", "blocked", "blocked"]);
    expect(checkFeasibility({ ...input, feeWei: null }).canSend).toBe(false);
    expect(statuses({ ...input, balances: { ETH: 100n, [TUSD]: null } })).toEqual(["ok", "ok", "short", "blocked"]);
    expect(checkFeasibility(input, new Set()).canSend).toBe(false);
  });

  it("gives the page the same answer as the controller after a round trip through JSON", () => {
    const view = JSON.parse(JSON.stringify(feasibilityView(input, { ETH: { label: "ETH", decimals: 18 } })));
    for (const ticked of [["a", "b", "c", "d"], ["b", "d"], ["c"]]) {
      expect(checkFeasibility(feasibilityInput(view), new Set(ticked))).toEqual(checkFeasibility(input, new Set(ticked)));
    }
  });
});
