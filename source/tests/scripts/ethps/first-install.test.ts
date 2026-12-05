import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("a first install on a new computer", () => {
  it("saves an API key although the data folder does not exist yet", () => {
    const data = join(mkdtempSync(join(tmpdir(), "ethps-first-")), "data"); // not created
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", 'const { writeEnv } = await import("./scripts/ethps/config.mjs"); writeEnv({ OPENROUTER_API_KEY: "sk-test" });'], {
      env: { ...process.env, ETHPS_DATA_DIR: data },
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(existsSync(join(data, ".env"))).toBe(true);
    expect(readFileSync(join(data, ".env"), "utf8")).toContain("OPENROUTER_API_KEY=sk-test");
  });
});
