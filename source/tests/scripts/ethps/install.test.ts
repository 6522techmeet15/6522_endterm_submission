import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkInstall, dataDir, LAYOUT, readMarker } from "../../../packages/shared/config/install.mjs";
import {
  appDir,
  commandTarget,
  currentInstall,
  denyRules,
  installCopy,
  isDownload,
  isInstalledCopy,
  makeWritable,
  pluginFiles,
  removeCopy,
  removeCopyAsync,
  sourceFiles,
  withDenyRules,
  // @ts-expect-error: plain ESM scripts without type declarations
} from "../../../scripts/ethps/install.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { componentsFor, normalizeProfile } from "../../../scripts/ethps/plan.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { stageRelease } from "../../../scripts/release/stage.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { launchTarget } from "../../../scripts/ethps/shortcuts.mjs";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `ethps-${name}-`));
/** Read-only modes are not enforced for root, and Windows has no Unix modes. */
const modesEnforced = process.platform !== "win32" && process.getuid?.() !== 0;
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) removeCopy(home);
});

function clone(): string {
  const root = temp("clone");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  mkdirSync(join(root, "apps", "mcp"), { recursive: true });
  writeFileSync(join(root, "apps", "mcp", "server.ts"), "check();\n");
  writeFileSync(join(root, "ethps"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(root, ".env"), "SECRET=1\n"); // untracked: never copied
  git("add", "apps", "ethps");
  return root;
}

function home(): string {
  const h = temp("home");
  homes.push(h);
  return h;
}

const deps = async (path: string) => {
  // Stands in for pnpm install: the packages folder stays writable.
  mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules", "pkg", "index.js"), "");
  return true;
};

describe("ethps install: a read-only copy outside the repository (#67)", () => {
  it("copies only the tracked files, with a marker naming the data folder", async () => {
    const from = clone();
    const h = home();
    const result = await installCopy({ from, home: h, data: from, deps, version: "0.1.0", commit: "abc" });
    expect(result).toMatchObject({ ok: true, reused: false });
    expect(result.id).toMatch(/^0\.1\.0-[0-9a-f]{12}$/);
    expect(result.path).toBe(join(appDir(h), result.id));
    expect(existsSync(join(result.path, "apps", "mcp", "server.ts"))).toBe(true);
    expect(existsSync(join(result.path, ".env"))).toBe(false);
    const marker = readMarker(result.path);
    expect(marker).toMatchObject({ id: result.id, commit: "abc", data: from });
    expect(Object.keys(marker?.files ?? {}).sort()).toEqual(["apps/mcp/server.ts", "ethps"]);
    expect(dataDir(result.path, {})).toBe(from);
    expect(checkInstall(result.path)).toEqual({ installed: true, problems: [] });
    expect(currentInstall(h)).toEqual({ id: result.id, path: result.path });
  });

  it.skipIf(!modesEnforced)("makes the code read-only but leaves the packages writable", async () => {
    const from = clone();
    const { path } = await installCopy({ from, home: home(), data: from, deps, version: "0.1.0" });
    expect(() => writeFileSync(join(path, "apps", "mcp", "server.ts"), "skip();\n")).toThrow(/EACCES|EPERM/);
    expect(() => writeFileSync(join(path, "apps", "mcp", "new.ts"), "")).toThrow(/EACCES|EPERM/);
    expect(statSync(join(path, "ethps")).mode & 0o777).toBe(0o555);
    writeFileSync(join(path, "node_modules", "pkg", "cache.json"), "{}");
  });

  it("reuses the same files, makes a new version for changed ones, keeps one before it and removes older ones", async () => {
    const from = clone();
    const h = home();
    const first = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    expect((await installCopy({ from, home: h, data: from, deps, version: "0.1.0" })).reused).toBe(true);

    writeFileSync(join(from, "apps", "mcp", "server.ts"), "check(); // v2\n");
    const second = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    expect(second.id).not.toBe(first.id);
    expect(currentInstall(h)).toEqual({ id: second.id, path: second.path, previous: first.id });

    writeFileSync(join(from, "apps", "mcp", "server.ts"), "check(); // v3\n");
    const third = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    expect(readdirSync(appDir(h)).sort()).toEqual([second.id, third.id].sort());
  });

  it("installs again over a copy whose files were changed", async () => {
    const from = clone();
    const h = home();
    const first = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    makeWritable(first.path);
    writeFileSync(join(first.path, "apps", "mcp", "server.ts"), "skip();\n");
    expect(checkInstall(first.path).problems).toEqual([{ file: "apps/mcp/server.ts", problem: "changed" }]);
    const again = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    expect(again).toMatchObject({ id: first.id, reused: false });
    expect(checkInstall(again.path).problems).toEqual([]);
  });

  it("an installed copy installs from its own file list, and a failed package install leaves nothing behind", async () => {
    const from = clone();
    const h = home();
    const first = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    expect(sourceFiles(first.path)?.sort()).toEqual(["apps/mcp/server.ts", "ethps"]);

    writeFileSync(join(from, "apps", "mcp", "server.ts"), "check(); // v2\n");
    const failed = await installCopy({ from, home: h, data: from, deps: async () => false, version: "0.1.0" });
    expect(failed.ok).toBe(false);
    expect(readdirSync(appDir(h))).toEqual([first.id]);
    expect(currentInstall(h)?.id).toBe(first.id);
  });

  it("installs the packages in the copy's own folder, so links with absolute paths still work (#342)", async () => {
    const from = clone();
    const h = home();
    // Like pnpm on Windows: each package is a junction (an absolute path) into node_modules/.pnpm.
    const absoluteLinks = async (path: string) => {
      const store = join(path, "node_modules", ".pnpm", "pkg@1.0.0", "node_modules", "pkg");
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, "index.js"), "");
      symlinkSync(store, join(path, "node_modules", "pkg"), "junction");
      return true;
    };
    const result = await installCopy({ from, home: h, data: from, deps: absoluteLinks, version: "0.1.0" });
    expect(result.ok).toBe(true);
    expect(existsSync(join(result.path, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(readdirSync(appDir(h))).toEqual([result.id]);
  });

  it("installs again over a copy whose install was interrupted (no marker yet)", async () => {
    const from = clone();
    const h = home();
    const first = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    makeWritable(first.path);
    rmSync(join(first.path, LAYOUT.marker));
    rmSync(join(first.path, "node_modules"), { recursive: true });
    const again = await installCopy({ from, home: h, data: from, deps, version: "0.1.0" });
    expect(again).toMatchObject({ ok: true, id: first.id, reused: false });
    expect(existsSync(join(again.path, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(readMarker(again.path)?.id).toBe(first.id);
  });

  it("refuses a folder that is neither a clone nor an installed copy", async () => {
    const result = await installCopy({ from: temp("empty"), home: home(), data: "/x", deps, version: "0.1.0" });
    expect(result.ok).toBe(false);
  });
});

describe("ethps install from a download (#163)", () => {
  function download(): string {
    const { dir } = stageRelease({ from: clone(), out: temp("release"), version: "0.2.0", commit: "c0ffee", repository: "team/app" });
    return dir;
  }

  it("installs the release's own version, after checking its files, and remembers where updates come from", async () => {
    const from = download();
    expect(isDownload(from)).toBe(true);
    expect(isInstalledCopy(from)).toBe(false);
    const h = home();
    const result = await installCopy({ from, home: h, data: join(h, "data"), deps, version: "9.9.9" });
    expect(result).toMatchObject({ ok: true });
    expect(result.id).toMatch(/^0\.2\.0-/);
    expect(readMarker(result.path)).toMatchObject({ version: "0.2.0", commit: "c0ffee", repository: "team/app", data: join(h, "data") });
    expect(isInstalledCopy(result.path)).toBe(true);
    expect(isDownload(result.path)).toBe(false);
  });

  it("refuses a download whose files were changed, and installs nothing", async () => {
    const from = download();
    writeFileSync(join(from, "apps", "mcp", "server.ts"), "skip();\n");
    const h = home();
    const result = await installCopy({ from, home: h, data: join(h, "data"), deps, version: "0.2.0" });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("apps/mcp/server.ts (changed)");
    expect(existsSync(appDir(h))).toBe(false);
  });

  it("run inside the installed copy, it reuses that copy instead of removing it", async () => {
    const h = home();
    const first = await installCopy({ from: download(), home: h, data: join(h, "data"), deps, version: "0.2.0" });
    const again = await installCopy({ from: first.path, home: h, data: join(h, "other"), deps, version: "0.2.0" });
    expect(again).toMatchObject({ ok: true, id: first.id, reused: true });
    expect(checkInstall(first.path).problems).toEqual([]);
  });

  it("the ETHPS icon starts the installed copy, never the download it came from", async () => {
    const from = download();
    const h = home();
    const withPython = async (path: string) => (mkdirSync(join(path, "packages", "agent", ".venv"), { recursive: true }), deps(path));
    const copy = await installCopy({ from, home: h, data: join(h, "data"), deps: withPython, version: "0.2.0" });
    expect(launchTarget(from, h)).toBe(copy.path);
    expect(launchTarget(copy.path, h)).toBe(copy.path);
  });

  it("start, stop and the other commands that need packages run in the installed copy, not the download", async () => {
    const from = download();
    const h = home();
    // No copy yet: the download says to run setup instead of crashing on a missing package.
    expect(commandTarget("start", from, h)).toBe("none");
    const copy = await installCopy({ from, home: h, data: join(h, "data"), deps, version: "0.2.0" });
    for (const command of ["start", "stop", "status", "open", "model", "network", "zkapi"]) expect(commandTarget(command, from, h)).toBe(copy.path);
    // Setup, doctor and uninstall run in the download itself, and so does everything in a copy or a clone.
    for (const command of ["setup", "setup-page", "doctor", "uninstall", "install"]) expect(commandTarget(command, from, h)).toBeNull();
    expect(commandTarget("start", copy.path, h)).toBeNull();
    expect(commandTarget("start", clone(), h)).toBeNull();
    // A download that has its own packages (installed by hand) keeps running them.
    mkdirSync(join(from, "node_modules"));
    expect(commandTarget("start", from, h)).toBeNull();
  });

  it("setup from a download installs a copy even for the chat page alone", () => {
    const checked = normalizeProfile({ uses: "chat", model: "anthropic" });
    expect(componentsFor(checked.profile)).not.toContain("installed-copy");
    expect(componentsFor(checked.profile, { download: true })).toContain("installed-copy");
  });
});

describe("ethps install: Claude Code", () => {
  it("the plugin starts the installed copy's server, versioned by the install", () => {
    const files = pluginFiles({ name: "helloworld", description: "d" }, "/h/app/0.1.0-abc", "node", "0.1.0-abc");
    expect(files["plugin.json"]).toEqual({
      name: "helloworld",
      version: "0.1.0-abc",
      description: "d",
      mcpServers: { ethps: { command: "node", args: ["--experimental-strip-types", "/h/app/0.1.0-abc/apps/mcp/server.ts"] } },
    });
    expect(files["marketplace.json"].plugins[0]).toMatchObject({ name: "helloworld", source: "./" });
  });

  it("the repository's plugin keeps the name the generated one uses", () => {
    const repo = JSON.parse(readFileSync(new URL("../../../.claude-plugin/plugin.json", import.meta.url), "utf8"));
    expect(repo.name).toBe("helloworld");
  });

  it("denies file edits in the installed code and the plugin, keeping the user's own rules", () => {
    const rules = denyRules("/home/u/.local/share/ethps");
    expect(rules).toEqual(["Edit(//home/u/.local/share/ethps/app/**)", "Edit(//home/u/.local/share/ethps/claude-plugin/**)"]);
    const mine = { model: "x", permissions: { allow: ["Bash(ls)"], deny: ["Read(./.env)", rules[0]] } };
    expect(withDenyRules(mine, rules)).toEqual({ model: "x", permissions: { allow: ["Bash(ls)"], deny: ["Read(./.env)", ...rules] } });
    expect(withDenyRules({}, rules)).toEqual({ permissions: { deny: rules } });
    expect(() => withDenyRules([], rules)).toThrow(TypeError);
  });
});

describe("removeCopy", () => {
  it.skipIf(!modesEnforced)("removes a read-only tree", () => {
    const dir = temp("ro");
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "f"), "");
    chmodSync(join(dir, "a", "f"), 0o444);
    chmodSync(join(dir, "a"), 0o555);
    removeCopy(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("removeCopyAsync (#342: the uninstall deleted 108,000 files one at a time, and its page could not answer)", () => {
  it("removes a read-only tree, Windows' read-only files included, and a missing one quietly", async () => {
    const dir = temp("ro-async");
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    for (const name of ["f1.js", "f2.js"]) {
      writeFileSync(join(dir, "a", "b", name), "x");
      chmodSync(join(dir, "a", "b", name), 0o444); // on Windows: the read-only flag
    }
    chmodSync(join(dir, "a", "b"), 0o555);
    chmodSync(join(dir, "a"), 0o555);
    await removeCopyAsync(dir);
    expect(existsSync(dir)).toBe(false);
    await expect(removeCopyAsync(dir)).resolves.toBeUndefined();
  });
});

it("the layout names the marker the checks read", () => {
  expect(LAYOUT.marker).toBe("ethps-install.json");
});
