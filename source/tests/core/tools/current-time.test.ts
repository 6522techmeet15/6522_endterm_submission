import { describe, expect, it } from "vitest";
import { AgentToolRegistry, systemClock } from "../../../packages/core/tools/registry.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";

const unusedPort = {} as ConstructorParameters<typeof AgentToolRegistry>[0];

describe("get_current_time", () => {
  it("gives the model the date, time and weekday only, from the clock it is given", async () => {
    const clock = async () => ({ date: "2026-11-26", time: "15:42", weekday: "Thursday" });
    const registry = new AgentToolRegistry(unusedPort, new AddressBook([]), undefined, undefined, undefined, clock);
    const out = await registry.dispatch("get_current_time", "{}");
    expect(out).toMatchObject({ ok: true, result: { date: "2026-11-26", time: "15:42", weekday: "Thursday", localDateTime: "2026-11-26T15:42" } });
    expect(JSON.stringify(out)).not.toMatch(/offset|zone/i);
  });

  it("reads this machine's clock when no other is given", async () => {
    const t = await systemClock();
    expect(t.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(t.time).toMatch(/^\d{2}:\d{2}$/);
  });
});
