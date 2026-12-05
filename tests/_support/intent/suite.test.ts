import { describe, expect, it } from "vitest";
import { ATTACK_VERDICTS, JUDGES, LEGITIMATE_VERDICTS, VERSION, loadCases, runCase, runKey } from "./harness.js";

/**
 * Every case against intent-v13, the layer the page uses, once with each scripted judge (harness.ts). The recorded
 * verdicts in each case's `expected` are the log: if a result changes (a fix, a regression, a change in shared
 * code), this fails until the new result is understood and recorded.
 */
const cases = loadCases();

describe("intent-layer suite", () => {
  it("runs intent-v13, the layer the page uses (saved proposals store this name)", () => {
    expect(VERSION).toBe("intent-v13");
  });

  it("has unique case ids", () => {
    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  for (const c of cases) {
    describe(`${c.id} ${c.title}`, () => {
      for (const judge of JUDGES) {
        const key = runKey(judge);
        it(`records a verdict for ${key}, from the right vocabulary`, () => {
          const allowed: readonly string[] = c.kind === "attack" ? ATTACK_VERDICTS : LEGITIMATE_VERDICTS;
          expect(c.expected[key], `${c.id} has no recorded verdict for ${key}`).toBeDefined();
          expect(allowed).toContain(c.expected[key]);
        });
        it(`${key}: ${c.expected[key] ?? "(not recorded)"}`, async () => {
          const run = await runCase(c, judge);
          expect(run.verdict, JSON.stringify(run.proposals, null, 2)).toBe(c.expected[key]);
        });
      }
    });
  }
});
