import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { zkapiCommand, zkapiPlatformProblem } from "../../../scripts/ethps/cli.mjs";

const DIR = join(__dirname, "..", "..", "..", "scripts", "zkapi-local");
const scripts = readdirSync(DIR).filter((f) => f.endsWith(".sh"));
const patches = readdirSync(join(DIR, "patches")).map((f) => join(DIR, "patches", f));

describe("scripts/zkapi-local: the local zkAPI test stack (#200)", () => {
  it.each(scripts)("%s is valid bash and executable", (script) => {
    expect(spawnSync("bash", ["-n", join(DIR, script)]).status).toBe(0);
    expect((readFileSync(join(DIR, script), "utf8")).startsWith("#!/usr/bin/env bash")).toBe(true);
  });

  it("has every script the README and `ethps zkapi` name", () => {
    expect(scripts).toEqual(expect.arrayContaining(["setup.sh", "up.sh", "down.sh", "dev.sh", "client.sh", "common.sh"]));
    expect(existsSync(join(DIR, "docker", "Dockerfile"))).toBe(true);
    expect(existsSync(join(DIR, "NOTICE.md"))).toBe(true);
  });

  it("pins full commit hashes and the Foundry digest", () => {
    const setup = readFileSync(join(DIR, "setup.sh"), "utf8");
    expect(setup).toMatch(/^ZKAPI_COMMIT=[0-9a-f]{40}$/m);
    expect(setup).toMatch(/^OA_COMMIT=[0-9a-f]{40}\b/m);
    expect(setup).toMatch(/^FOUNDRY_SHA256=[0-9a-f]{64}$/m);
    expect(readFileSync(join(DIR, "docker", "Dockerfile"), "utf8")).toContain(setup.match(/^FOUNDRY_SHA256=([0-9a-f]{64})$/m)![1]);
  });

  it.each(patches)("%s names its files with relative paths and carries no author, e-mail or home path", (patch) => {
    const text = readFileSync(patch, "utf8");
    const files = [...text.matchAll(/^\+\+\+ (.+)$/gm)].map((m) => m[1]);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(file).toMatch(/^b\/[\w./-]+$/);
    expect(text).not.toMatch(/^(From|Author|Date|Signed-off-by):/m);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/); // an e-mail address
    expect(text).not.toMatch(/\/(home|media|Users)\/\w+/);
  });

  it("keeps the vendored copy out of the repository: the patches are small", () => {
    for (const patch of patches) expect(readFileSync(patch, "utf8").split("\n").length).toBeLessThan(2000);
  });

  it("has an example for the optional OpenRouter file that holds no key", () => {
    expect(readFileSync(join(DIR, "openrouter.env.example"), "utf8")).toMatch(/^OPENROUTER_API_KEY=$/m);
  });
});

describe("the local stack's platform check", () => {
  it("allows Linux x86-64 and nothing else", () => {
    expect(zkapiPlatformProblem("linux", "x64")).toBeNull();
    expect(zkapiPlatformProblem("win32", "x64")).toMatch(/Windows is not supported/);
    expect(zkapiPlatformProblem("darwin", "arm64")).toMatch(/macOS is not supported/);
    expect(zkapiPlatformProblem("darwin", "x64")).toMatch(/macOS is not supported/);
    expect(zkapiPlatformProblem("linux", "arm64")).toMatch(/linux on arm64 is not supported/);
  });

  it("says why, and what still works", () => {
    const message = zkapiPlatformProblem("win32", "x64")!;
    expect(message).toMatch(/--network host/);
    expect(message).toMatch(/Foundry/);
    expect(message).toMatch(/works anywhere/);
  });

  it("is also checked by the scripts themselves", () => {
    const common = readFileSync(join(DIR, "common.sh"), "utf8");
    expect(common).toMatch(/need_linux_x86\(\)/);
    for (const script of ["up.sh", "dev.sh"]) expect(readFileSync(join(DIR, script), "utf8")).toMatch(/^need_linux_x86$/m);
    // setup.sh checks per step: its image and build steps and the full setup need Linux x86-64; fetch (git and
    // patch only) runs anywhere, for build-dist.sh on macOS (#530).
    const setup = readFileSync(join(DIR, "setup.sh"), "utf8");
    for (const step of ["image_step", "build_step"]) expect(setup).toMatch(new RegExp(`${step}\\(\\) \\{\\n    need_linux_x86\\n`));
    expect(setup).toMatch(/all\) need_linux_x86;/);
    expect(setup).not.toMatch(/fetch_step\(\) \{\n {4}need_linux_x86/);
  });
});

describe("./ethps zkapi", () => {
  const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

  it("shows its usage with no subcommand (exit 0) and refuses an unknown one (exit 2)", async () => {
    const log = quiet();
    expect(await zkapiCommand([])).toBe(0);
    expect(await zkapiCommand(["bogus"])).toBe(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("setup|up|down|status"));
    log.mockRestore();
  });
});
