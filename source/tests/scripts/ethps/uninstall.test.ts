// `ethps uninstall` (#328), in a throwaway home. PATH is emptied so no real claude or codex is touched.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const saved = { ...process.env };
let root = "";
let home = "";
let ethps = "";
let data = "";
/** Where Claude Desktop keeps its config on this platform (macOS and Linux differ), as the uninstall finds it. */
let desktopConfig = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ethps-uninstall-"));
  home = join(root, "home");
  ethps = join(home, ".local", "share", "ethps");
  data = join(ethps, "data");
  Object.assign(process.env, { HOME: home, PATH: join(root, "empty-bin"), XDG_CONFIG_HOME: join(home, ".config"), CLAUDE_CONFIG_DIR: join(home, ".claude") });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  process.env = saved;
});

async function setUp() {
  const { makeReadOnly } = await import("../../../scripts/ethps/install.mjs");
  const copy = join(ethps, "app", "1.0.0-abc");
  mkdirSync(join(copy, "node_modules", "x"), { recursive: true });
  writeFileSync(join(copy, "ethps-install.json"), "{}");
  makeReadOnly(copy); // installed copies are read-only: a plain delete fails
  writeFileSync(join(ethps, "current.json"), "{}");
  mkdirSync(join(ethps, "claude-plugin"), { recursive: true });
  mkdirSync(join(ethps, "node-v22.17.0", "bin"), { recursive: true });
  writeFileSync(join(ethps, "node-v22.17.0", "bin", "node"), "");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  rmSync(join(home, ".local", "bin", "node"), { force: true });
  symlinkSync(join(ethps, "node-v22.17.0", "bin", "node"), join(home, ".local", "bin", "node"));
  writeFileSync(join(home, ".local", "bin", "mytool"), ""); // the user's own: never touched
  mkdirSync(join(ethps, "tools", "ollama"), { recursive: true });
  mkdirSync(join(ethps, "tools", "uv"), { recursive: true });
  writeFileSync(join(ethps, "tools", "uv", "uv"), "");
  // The zkAPI client ETHPS installed (part of the app), and its wallet (part of the settings).
  mkdirSync(join(ethps, "zkapi", "zkapi-client-abc"), { recursive: true });
  writeFileSync(join(ethps, "zkapi", "zkapi-client-abc", "zkapi-clientd"), "");
  mkdirSync(join(data, ".ethps-local", "zkapi-client", "profile"), { recursive: true });
  mkdirSync(join(home, ".cache", "ethps", "cpython-wasi"), { recursive: true });
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, ".env"), "LLM_API_KEY=x");
  const { denyRules } = await import("../../../scripts/ethps/install.mjs");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ theme: "dark", permissions: { deny: ["Bash(rm:*)", ...denyRules(ethps)] } }));
  const { configCandidates } = await import("../../../scripts/ethps/desktop-config.mjs");
  desktopConfig = configCandidates(process.platform, process.env, home)[0];
  mkdirSync(dirname(desktopConfig), { recursive: true });
  writeFileSync(desktopConfig, JSON.stringify({ mcpServers: { ethps: { command: "node" }, other: { command: "x" } } }));
}

describe.skipIf(process.platform === "win32")("ethps uninstall", () => {
  it("removes what ETHPS set up, keeps settings when asked, and leaves the user's own things", async () => {
    await setUp();
    const { runUninstall } = await import("../../../scripts/ethps/uninstall.mjs");
    const result = await runUninstall({ keepSettings: true }, { home: ethps, data, stop: async () => true });
    expect(result).toEqual({ ok: true, manual: [] });
    expect(existsSync(join(ethps, "app"))).toBe(false);
    expect(existsSync(join(ethps, "current.json"))).toBe(false);
    expect(existsSync(join(ethps, "claude-plugin"))).toBe(false);
    expect(existsSync(join(home, ".cache", "ethps"))).toBe(false);
    expect(existsSync(join(ethps, "zkapi"))).toBe(false); // the zkAPI client goes with the app
    // Kept: settings, and the tools (not asked to remove them).
    expect(readFileSync(join(data, ".env"), "utf8")).toBe("LLM_API_KEY=x");
    expect(existsSync(join(ethps, "tools", "ollama"))).toBe(true);
    expect(existsSync(join(ethps, "tools", "uv"))).toBe(true);
    expect(existsSync(join(data, ".ethps-local", "zkapi-client", "profile"))).toBe(true);
    expect(existsSync(join(home, ".local", "bin", "node"))).toBe(true);
    // Claude Code keeps its other settings and rules; Claude Desktop its other servers.
    expect(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"))).toEqual({ theme: "dark", permissions: { deny: ["Bash(rm:*)"] } });
    expect(JSON.parse(readFileSync(desktopConfig, "utf8")).mcpServers).toEqual({ other: { command: "x" } });
  });

  it("also removes settings and the tools it installed when asked, then its empty folder", async () => {
    await setUp();
    const { runUninstall } = await import("../../../scripts/ethps/uninstall.mjs");
    expect((await runUninstall({ keepSettings: false, removeTools: true }, { home: ethps, data, stop: async () => true })).ok).toBe(true);
    expect(existsSync(ethps)).toBe(false);
    expect(existsSync(join(home, ".local", "bin", "node"))).toBe(false);
    expect(existsSync(join(home, ".local", "bin", "mytool"))).toBe(true);
  });

  it("removes only the parts of the data and the tools that were ticked", async () => {
    await setUp();
    const { DatabaseSync } = await import("node:sqlite");
    const file = join(data, "general.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE contacts (name TEXT); CREATE TABLE chats (id TEXT); CREATE TABLE page_state (k TEXT)");
    db.exec("INSERT INTO contacts VALUES ('alice'); INSERT INTO chats VALUES ('c1'); INSERT INTO page_state VALUES ('x')");
    db.close();
    const { runUninstall } = await import("../../../scripts/ethps/uninstall.mjs");
    const result = await runUninstall({ removeChats: true, removeTools: ["ollama"] }, { home: ethps, data, stop: async () => true });
    expect(result.ok).toBe(true);
    const after = new DatabaseSync(file);
    const count = (t: string) => (after.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect([count("contacts"), count("chats"), count("page_state")]).toEqual([1, 0, 1]);
    after.close();
    // Settings kept; only Ollama of the tools.
    expect(readFileSync(join(data, ".env"), "utf8")).toBe("LLM_API_KEY=x");
    expect(existsSync(join(ethps, "tools", "ollama"))).toBe(false);
    expect(existsSync(join(ethps, "tools", "uv"))).toBe(true);
    expect(existsSync(join(home, ".local", "bin", "node"))).toBe(true);
  });

  it("lists uv with the tools it installed, and warns that removing the settings loses the zkAPI wallet", async () => {
    // Its own folders: setUp's installed copy is read-only until an uninstall removes it.
    const own = mkdtempSync(join(tmpdir(), "ethps-tools-"));
    mkdirSync(join(own, "tools", "ollama"), { recursive: true });
    mkdirSync(join(own, "tools", "uv"), { recursive: true });
    mkdirSync(join(own, "node-v22.17.0"), { recursive: true });
    mkdirSync(join(own, "data", ".ethps-local", "zkapi-client", "profile"), { recursive: true });
    const { TOOLS, toolsPresent, normalizeOptions, zkapiWalletWarning } = await import("../../../scripts/ethps/uninstall.mjs");
    expect(TOOLS).toContain("uv");
    expect(normalizeOptions({ removeTools: true }).removeTools).toContain("uv");
    expect(toolsPresent(own, join(own, "tools"))).toEqual({ ollama: true, uv: true, foundry: false, node: true });
    expect(zkapiWalletWarning(join(own, "data"))).toMatch(/zkAPI client's wallet.*Sepolia test ETH.*withdraw it first/);
    rmSync(join(own, "data", ".ethps-local", "zkapi-client"), { recursive: true });
    expect(zkapiWalletWarning(join(own, "data"))).toBeNull();
    rmSync(own, { recursive: true });
  });

  it("keeps a clone that an installed copy keeps its data in, removing only its .ethps-local (#358)", async () => {
    await setUp();
    const clone = join(root, "my-clone");
    mkdirSync(join(clone, ".git"), { recursive: true });
    mkdirSync(join(clone, ".ethps-local"), { recursive: true });
    writeFileSync(join(clone, ".ethps-local", "general.db"), "");
    writeFileSync(join(clone, ".env"), "LLM_API_KEY=x");
    writeFileSync(join(clone, "work.txt"), "not committed yet");
    const { runUninstall } = await import("../../../scripts/ethps/uninstall.mjs");
    expect((await runUninstall({ keepSettings: false }, { home: ethps, data: clone, stop: async () => true })).ok).toBe(true);
    expect(existsSync(join(clone, ".git"))).toBe(true);
    expect(readFileSync(join(clone, ".env"), "utf8")).toBe("LLM_API_KEY=x");
    expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("not committed yet");
    expect(existsSync(join(clone, ".ethps-local"))).toBe(false);
  });

  it("goes on after a step that fails, and lists it", async () => {
    const { runUninstall } = await import("../../../scripts/ethps/uninstall.mjs");
    const states: string[] = [];
    const result = await runUninstall({ keepSettings: true }, { home: ethps, data, stop: async () => { throw new Error("busy"); } }, (id: string, s: string) => states.push(`${id}=${s}`));
    expect(result.ok).toBe(false);
    expect(result.manual[0]).toMatch(/Stop ETHPS if it runs did not finish/);
    expect(states).toContain("home=done");
  });
});

describe("removeAfterExitScript: ETHPS's own Node, running the uninstall on Windows, goes after it exits (#342)", () => {
  it("waits for the process, then deletes the folder, the home only when empty, and itself, starting no other program", async () => {
    const { removeAfterExitScript } = await import("../../../scripts/ethps/uninstall.mjs");
    const script: string = removeAfterExitScript(4321, String.raw`C:\Users\Zoë Last\AppData\Local\ethps\node-v22`, String.raw`C:\Users\Zoë Last\AppData\Local\ethps`);
    expect(script).toContain("var pid = 4321,");
    // The paths as JScript strings, in ASCII (Windows Script Host reads the file in the system's code page).
    expect(script).toContain(String.raw`folder = "C:\\Users\\Zo\u00eb Last\\AppData\\Local\\ethps\\node-v22"`);
    expect([...script].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    // Every program it started opened a console window (#342): no Run, Exec or shell.
    expect(script).not.toMatch(/\.Run\(|\.Exec\(|WScript\.Shell|cmd|tasklist|ping/i);
  });

  it.runIf(process.platform === "win32")("deletes the folder once the process has exited (here: one that never ran)", async () => {
    const { removeAfterExitScript } = await import("../../../scripts/ethps/uninstall.mjs");
    const { execFileSync } = await import("node:child_process");
    const base = mkdtempSync(join(tmpdir(), "ethps-after-exit-"));
    const etHome = join(base, "ethps");
    mkdirSync(join(etHome, "node-v22", "node_modules"), { recursive: true });
    writeFileSync(join(etHome, "node-v22", "node.exe"), "");
    const script = join(base, "remove.js");
    writeFileSync(script, removeAfterExitScript(2 ** 31 - 2, join(etHome, "node-v22"), etHome));
    execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wscript.exe"), ["//B", "//NoLogo", "//E:JScript", script], { stdio: "ignore" });
    expect(existsSync(etHome)).toBe(false);
    expect(existsSync(script)).toBe(false);
    rmSync(base, { recursive: true, force: true });
  });
});

describe("withoutDenyRules", () => {
  it("removes only ETHPS's rules, and an emptied list", async () => {
    const { withoutDenyRules } = await import("../../../scripts/ethps/uninstall.mjs");
    expect(withoutDenyRules({ permissions: { deny: ["a", "b"], allow: ["c"] } }, ["b"])).toEqual({ permissions: { deny: ["a"], allow: ["c"] } });
    expect(withoutDenyRules({ permissions: { deny: ["b"] } }, ["b"])).toEqual({ permissions: {} });
    expect(withoutDenyRules({ x: 1 }, ["b"])).toEqual({ x: 1 });
  });
});
