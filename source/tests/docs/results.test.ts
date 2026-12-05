/**
 * tests/results.json (at the repository root, next to source/) names both commands that reproduce it. A copy of
 * source/ without tests/ next to it skips this test.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RESULTS = resolve(fileURLToPath(new URL("../../", import.meta.url)), "..", "tests", "results.json");

describe.skipIf(!existsSync(RESULTS))("tests/results.json", () => {
  it("says how to reproduce the scripted part and the Real model part", () => {
    const { howToReproduce } = JSON.parse(readFileSync(RESULTS, "utf8")) as { howToReproduce: string };
    expect(howToReproduce).toContain("tests/run.sh");
    expect(howToReproduce).toContain("tests/run-real-model.sh");
  });
});
