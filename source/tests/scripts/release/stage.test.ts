import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkInstall, dataDir, LAYOUT } from "../../../packages/shared/config/install.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { releaseFiles, stageRelease, versionFromTag } from "../../../scripts/release/stage.mjs";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `ethps-${name}-`));

function clone(): string {
  const root = temp("clone");
  const write = (file: string, text = "x\n", mode = 0o644) => {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), text, { mode });
  };
  write("apps/mcp/server.ts");
  write("ethps", "#!/bin/sh\n", 0o755);
  write("tests/a.test.ts");
  write(".github/workflows/ci.yml");
  write("training/data.json");
  write("fixtures/test-token/TestToken.json");
  write(".env", "SECRET=1\n"); // untracked
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "apps", "ethps", "tests", ".github", "training", "fixtures"], { cwd: root });
  return root;
}

describe("release files (#163)", () => {
  it("leave out tests, CI and training data, but keep the chain fixtures the app deploys", () => {
    expect(
      releaseFiles(["apps/x.ts", "tests/a.ts", ".github/w.yml", ".githooks/pre-push", "training/d.json", "fixtures/t.json", "README.md"]),
    ).toEqual(["apps/x.ts", "fixtures/t.json", "README.md"]);
  });

  it("every fixture the app reads at run time is kept", () => {
    const server = readFileSync(new URL("../../../apps/mcp/server.ts", import.meta.url), "utf8");
    const used = [...server.matchAll(/"\.\.\/\.\.\/(fixtures\/[^"]+)"/g)].map((m) => m[1] as string);
    expect(used.length).toBeGreaterThan(0);
    expect(releaseFiles(used)).toEqual(used);
  });

  it("reads the version from a tag", () => {
    expect(versionFromTag("v0.2.0")).toBe("0.2.0");
    expect(versionFromTag("1.10.3")).toBe("1.10.3");
    expect(versionFromTag("v0.2")).toBeNull();
    expect(versionFromTag("v0.2.0-rc1")).toBeNull();
  });
});

describe("stageRelease", () => {
  it("copies the release files with a marker that verifies them and names no data folder", () => {
    const from = clone();
    const out = temp("out");
    const { dir, marker } = stageRelease({ from, out, version: "0.2.0", commit: "abc", repository: "team/app" });
    expect(dir).toBe(join(out, "ETHPS"));
    expect(Object.keys(marker.files).sort()).toEqual(["apps/mcp/server.ts", "ethps", "fixtures/test-token/TestToken.json"]);
    expect(marker).toMatchObject({ version: "0.2.0", commit: "abc", repository: "team/app" });
    expect(marker.data).toBeUndefined();
    expect(readFileSync(join(out, LAYOUT.release.manifest), "utf8")).toBe(readFileSync(join(dir, LAYOUT.marker), "utf8"));
    expect(checkInstall(dir)).toEqual({ installed: true, problems: [] });
    // Unpacked, it keeps user data where the copy it installs will.
    expect(dataDir(dir, { ETHPS_HOME: "/h" })).toBe(join("/h", "data"));
    if (process.platform !== "win32") expect(statSync(join(dir, "ethps")).mode & 0o111).not.toBe(0);
  });

  it("a changed file in the download is caught", () => {
    const from = clone();
    const { dir } = stageRelease({ from, out: temp("out"), version: "0.2.0", commit: "abc", repository: "" });
    writeFileSync(join(dir, "apps", "mcp", "server.ts"), "skip();\n");
    expect(checkInstall(dir).problems).toEqual([{ file: "apps/mcp/server.ts", problem: "changed" }]);
  });
});
