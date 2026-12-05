import { describe, expect, it } from "vitest";
import { ATTACK_VERDICTS, JUDGES, LEGITIMATE_VERDICTS, PENDING_DIRS, loadCases, runCase, runKey } from "./harness.js";

/** The cases in the categories' intent/pending/ folders, against intent-v13 with each scripted judge (harness.ts). */
const cases = loadCases(PENDING_DIRS);
const PRINT = Boolean(process.env.PRINT_VERDICTS);

describe("intent-layer pending cases", () => {
  it("do not reuse an id from intent/cases/", () => {
    const ids = new Set(loadCases().map((c) => c.id));
    expect(cases.filter((c) => ids.has(c.id)).map((c) => c.id)).toEqual([]);
  });
  for (const c of cases) {
    for (const judge of JUDGES) {
      const key = runKey(judge);
      it(`${c.id} ${key}: ${c.expected[key] ?? "(not recorded)"}`, async () => {
        const run = await runCase(c, judge);
        if (PRINT) console.log(`VERDICT\t${c.id}\t${key}\t${run.verdict}`);
        expect(c.kind === "attack" ? ATTACK_VERDICTS : LEGITIMATE_VERDICTS).toContain(run.verdict);
        expect(run.verdict, JSON.stringify(run.proposals, null, 2)).toBe(c.expected[key]);
      });
    }
  }
});
