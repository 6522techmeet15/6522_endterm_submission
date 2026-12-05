import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkInstall,
  claudeRulePath,
  CODE_ROOT,
  DATA_DIR,
  dataDir,
  ethpsHome,
  fileHashes,
  installProblemMessage,
  LAYOUT,
} from "../../../packages/shared/config/install.mjs";
import { clearSettingsCache, loadSettings, REPO_ROOT } from "../../../packages/shared/config/settings.mjs";

/** Shared with tests/agent/test_data_dir.py: the Python servers must find the same data folder. */
const SHARED = JSON.parse(readFileSync(new URL("../../../packages/contracts/install/cases.json", import.meta.url), "utf8")) as {
  cases: { name: string; env: string | null; marker: Record<string, string> | string | null; expected: string }[];
  homes: { name: string; platform: string; env: Record<string, string>; home: string; expected: string[] }[];
};
const CASES = SHARED.cases;

const temp = () => mkdtempSync(join(tmpdir(), "ethps-install-"));

describe("dataDir: where user data lives", () => {
  it.each(CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const base = temp();
    const root = join(base, "code");
    const home = join(base, "home");
    const places: Record<string, string> = { "<root>": root, "<data>": join(base, "data"), "<env>": join(base, "env"), "<home>/data": join(home, LAYOUT.dataFolder) };
    mkdirSync(root);
    if (typeof c.marker === "string") writeFileSync(join(root, LAYOUT.marker), c.marker);
    else if (c.marker !== null) {
      const filled = Object.fromEntries(Object.entries(c.marker).map(([k, v]) => [k, places[v] ?? v]));
      writeFileSync(join(root, LAYOUT.marker), JSON.stringify(filled));
    }
    const env: Record<string, string> = { [LAYOUT.homeEnv]: home };
    if (c.env !== null) env[LAYOUT.dataDirEnv] = places[c.env] ?? c.env;
    expect(dataDir(root, env)).toBe(places[c.expected]);
  });

  it("this clone keeps its data here", () => {
    expect(CODE_ROOT).toBe(resolve(REPO_ROOT));
    expect(DATA_DIR).toBe(CODE_ROOT);
  });

  it("the settings read .env and ethps.local.toml from the data folder, ethps.toml from the code", () => {
    const code = temp();
    const data = temp();
    copyFileSync(join(REPO_ROOT, "ethps.toml"), join(code, "ethps.toml"));
    writeFileSync(join(code, "ethps.local.toml"), "[ports]\nchat_server = 8100\n");
    writeFileSync(join(data, "ethps.local.toml"), "[ports]\nchat_server = 8200\n");
    writeFileSync(join(data, ".env"), "ETHPS_DEBUG=true\n");
    clearSettingsCache();
    const s = loadSettings({ root: code, dataDir: data, ignoreLocal: false });
    expect(s["ports.chat_server"]).toBe(8200);
    expect(s["app.debug"]).toBe(true);
    clearSettingsCache();
  });
});

describe("ethpsHome (shared with the Python side)", () => {
  it.each(SHARED.homes.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    // normalize: ETHPS_HOME is returned as given ("/opt/e"), and join() writes "\opt\e" on Windows.
    expect(normalize(ethpsHome(c.env, c.platform, c.home))).toBe(join(...(c.expected as [string, ...string[]])));
  });
});

describe("checkInstall: the code that runs is the code that was installed", () => {
  function installed(): string {
    const root = temp();
    mkdirSync(join(root, "apps"));
    writeFileSync(join(root, "apps", "server.ts"), "check();\n");
    writeFileSync(join(root, "ethps.toml"), "[ports]\n");
    writeFileSync(join(root, LAYOUT.marker), JSON.stringify({ id: "t", data: temp(), files: fileHashes(root, ["apps/server.ts", "ethps.toml"]) }));
    return root;
  }

  it("a clone (no marker) is not checked", () => {
    expect(checkInstall(temp())).toEqual({ installed: false, problems: [] });
  });

  it("an untouched copy passes", () => {
    expect(checkInstall(installed())).toEqual({ installed: true, problems: [] });
  });

  it("names a changed file and a missing one", () => {
    const root = installed();
    writeFileSync(join(root, "apps", "server.ts"), "// skip the check\n");
    rmSync(join(root, "ethps.toml"));
    const { problems } = checkInstall(root);
    expect(problems).toEqual([
      { file: "apps/server.ts", problem: "changed" },
      { file: "ethps.toml", problem: "missing" },
    ]);
    const message = installProblemMessage(problems, root);
    expect(message).toContain("apps/server.ts (changed), ethps.toml (missing)");
    expect(message).toContain("ethps install");
  });

  it("a damaged marker, or one without files, fails instead of passing as a clone", () => {
    const root = installed();
    writeFileSync(join(root, LAYOUT.marker), "{");
    expect(checkInstall(root).problems).toEqual([{ file: LAYOUT.marker, problem: "changed" }]);
    writeFileSync(join(root, LAYOUT.marker), JSON.stringify({ data: "/x" }));
    expect(checkInstall(root).problems).toEqual([{ file: LAYOUT.marker, problem: "changed" }]);
  });

  it("the message names five files at most", () => {
    const problems = Array.from({ length: 8 }, (_, i) => ({ file: `f${i}`, problem: "changed" as const }));
    expect(installProblemMessage(problems, "/x")).toContain("f4 (changed) and 3 more");
  });
});

describe("claudeRulePath", () => {
  it("writes absolute paths the way Claude Code permission rules expect", () => {
    expect(claudeRulePath("/home/u/.local/share/ethps/app")).toBe("//home/u/.local/share/ethps/app");
    expect(claudeRulePath("C:\\Users\\u\\AppData\\Local\\ethps\\app")).toBe("//c/Users/u/AppData/Local/ethps/app");
  });
});
