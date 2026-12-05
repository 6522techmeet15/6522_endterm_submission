import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../scripts/chain/anvil.mjs", import.meta.url));

function anvil(args: string[], env: Record<string, string>) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ETHPS_IGNORE_LOCAL_SETTINGS: "1", ...env } });
}

describe("pnpm anvil (scripts/chain/anvil.mjs)", () => {
  it("--rpc-url prints the chain's address on ports.anvil", () => {
    const r = anvil(["--rpc-url"], { ETHPS_ANVIL_PORT: "8600" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("http://127.0.0.1:8600");
  });

  it("a wrong port stops it with the settings' message, not a stack trace", () => {
    const r = anvil(["--rpc-url"], { ETHPS_ANVIL_PORT: "80" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/ETHPS_ANVIL_PORT/);
    expect(r.stderr).not.toMatch(/at .*\.mjs:\d+/);
  });
});
