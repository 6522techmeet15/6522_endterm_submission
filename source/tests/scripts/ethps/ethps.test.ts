import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM scripts without type declarations
import { componentsFor, needsChatServer, normalizeProfile, servicesFor, updateStepsFor } from "../../../scripts/ethps/plan.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { getTomlInt, getTomlKey, parseEnv, portWithoutPackages, setEnvKeys, setTomlKey, tokenValues } from "../../../scripts/ethps/config.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { browserDirs, CHROME_STORE_ID, FIREFOX_ID, findMetaMask } from "../../../scripts/ethps/metamask.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { parseArgs } from "../../../scripts/ethps/cli.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { MACOS_MIN, macosVersion, nodeCommand, withCodexTimeout } from "../../../scripts/ethps/components.mjs";

const profile = (raw: object) => {
  const r = normalizeProfile(raw);
  if (!r.ok) throw new Error(r.problems.join(" "));
  return r.profile;
};

describe("ethps plan: install only what the choices need", () => {
  it("checks the macOS version first, before any download, only when the chat server is needed", () => {
    const chat = componentsFor(profile({ uses: "chat", network: "anvil", model: "ollama" }), { download: true });
    expect(chat.slice(0, 3)).toEqual(["disk-space", "os-version", "node"]);
    expect(componentsFor(profile({ uses: "claude", network: "anvil" }))).not.toContain("os-version");
  });

  it("reads the macOS version, and nothing on another system (onnxruntime and Ollama need macOS 14)", () => {
    expect(MACOS_MIN).toBe(14);
    expect(macosVersion("darwin", () => "15.1.1")).toEqual([15, 1, 1]);
    expect(macosVersion("darwin", () => "13.6")).toEqual([13, 6]);
    expect(macosVersion("darwin", () => "")).toBeNull();
    expect(macosVersion("linux", () => "15.0")).toBeNull();
  });

  it("Claude Code on Sepolia needs the chat server's Python for its relay, but no guard models, no model, no Foundry (#466)", () => {
    const ids = componentsFor(profile({ uses: "claude", network: "sepolia" }));
    expect(ids).toEqual(["disk-space", "os-version", "git", "node", "pnpm", "js-deps", "uv", "python-deps", "chat-tokens", "settings", "light-client-nodes", "installed-copy", "claude-deny", "mcp-claude", "metamask"]);
    expect(servicesFor(profile({ uses: "claude" }))).toEqual([]);
    // A download installs Python only into the installed copy.
    expect(componentsFor(profile({ uses: "desktop", network: "sepolia" }), { download: true })).toEqual(expect.arrayContaining(["uv", "chat-tokens"]));
    expect(componentsFor(profile({ uses: "desktop", network: "sepolia" }), { download: true })).not.toContain("python-deps");
  });

  it("an assistant on Anvil reads the chain directly, so it needs no Python (#466)", () => {
    const p = profile({ uses: "desktop", network: "anvil" });
    expect(needsChatServer(p)).toBe(false);
    expect(componentsFor(p)).not.toContain("uv");
    expect(componentsFor(p)).not.toContain("chat-tokens");
    expect(needsChatServer(profile({ uses: "desktop", network: "sepolia" }))).toBe(true);
    expect(needsChatServer(profile({ uses: "chat", network: "anvil" }))).toBe(true);
  });

  it("a download needs no git (only a clone's update uses it)", () => {
    const ids = componentsFor({ uses: ["claude"], network: "sepolia" }, { download: true });
    expect(ids).not.toContain("git");
    expect(ids[0]).toBe("disk-space");
  });

  it("Anvil adds Foundry; the chat page adds Python, tokens and its model", () => {
    const ids = componentsFor(profile({ uses: "codex,chat", network: "anvil", model: "ollama", documents: true }));
    expect(ids).toEqual([
      "disk-space", "os-version", "git", "node", "pnpm", "js-deps", "foundry",
      "chat-models", "uv", "python-deps", "chat-tokens", "ollama", "ollama-model", "document-reader",
      "settings", "installed-copy", "mcp-codex", "shortcuts", "metamask",
    ]);
    expect(servicesFor(profile({ uses: "chat", network: "anvil", model: "ollama", documents: true }))).toEqual(["ollama", "anvil", "chat-server", "document-reader", "web"]);
  });

  it("zkAPI checks its client and needs neither a key nor Ollama (its fallback is none by default, #200)", () => {
    const ids = componentsFor(profile({ uses: "chat", model: "zkapi" }));
    expect(ids).toContain("zkapi-client");
    expect(ids).not.toContain("ollama");
    expect(ids).not.toContain("ollama-model");
    expect(ids.some((id: string) => id.startsWith("api-key-"))).toBe(false);
    expect(servicesFor(profile({ uses: "chat", model: "zkapi" }))).toEqual(["chat-server", "document-reader", "web"]);
  });

  it("a hosted model asks for its key instead of installing Ollama", () => {
    const ids = componentsFor(profile({ uses: "chat", model: "anthropic" }));
    expect(ids).toContain("api-key-anthropic");
    expect(ids).not.toContain("ollama");
    expect(servicesFor(profile({ uses: "chat", model: "anthropic" }))).toEqual(["chat-server", "document-reader", "web"]);
  });

  it("refuses unknown choices with a message that lists the right ones, and drops chat-only fields without chat", () => {
    expect(normalizeProfile({ uses: "claude,teams", network: "mainnet" })).toEqual({
      ok: false,
      problems: [
        '"teams" is not a way to use ETHPS. Use one or more of: claude, codex, desktop, chat.',
        '"mainnet" is not a network ETHPS supports. Use one of: sepolia, ethereum, anvil.',
      ],
    });
    expect(normalizeProfile({ uses: [] })).toMatchObject({ ok: false });
    expect(profile({ uses: "claude", model: "ollama", reader: "local" })).toEqual({ version: 1, uses: ["claude"], network: "sepolia" });
  });

  it("ignores the intent reader choice a profile saved before the reader was removed (decision 40)", () => {
    expect(profile({ uses: "chat", model: "ollama", reader: "local" })).toEqual({ version: 1, uses: ["chat"], network: "sepolia", model: "ollama", documents: true });
  });

  it("always sets up the document reader with chat; only a profile saved without it keeps it off (#512)", () => {
    expect(componentsFor(profile({ uses: "chat", model: "anthropic" }))).toContain("document-reader");
    expect(profile({ uses: "chat", model: "anthropic", documents: false }).documents).toBe(false);
    expect(profile({ uses: "claude" })).not.toHaveProperty("documents");
  });
});

describe("ethps update: redo only what changed", () => {
  const chat = profile({ uses: "claude,chat", network: "anvil", model: "ollama", documents: true });

  it("maps changed files to the steps that depend on them", () => {
    const { steps } = updateStepsFor(["pnpm-lock.yaml", "packages/agent/uv.lock", "packages/security/document_reader/Dockerfile", ".claude-plugin/plugin.json"], chat);
    expect(steps).toEqual(["js-deps", "python-deps", "document-reader", "installed-copy", "mcp-claude", "shortcuts"]);
  });

  it("a new pinned WebAssembly runtime is installed again (#106)", () => {
    for (const file of ["reader/wasm.py", "scripts/install_wasm_runtime.py"]) {
      expect(updateStepsFor([`packages/security/document_reader/${file}`], chat).steps).toContain("document-reader");
    }
    expect(updateStepsFor(["packages/security/document_reader/reader/server.py"], chat).steps).not.toContain("document-reader");
  });

  it("the ETHPS icon is made for the chat page only, and follows a new installed copy (#165)", () => {
    expect(componentsFor(profile({ uses: "claude" }))).not.toContain("shortcuts");
    expect(componentsFor(profile({ uses: "chat" }))).toContain("shortcuts");
    expect(updateStepsFor(["README.md"], profile({ uses: "claude" })).steps).not.toContain("shortcuts");
  });

  it("any change makes a new installed copy for the MCP clients, and none without them (#67)", () => {
    const all = profile({ uses: "claude,codex,desktop" });
    expect(updateStepsFor(["README.md"], all).steps).toEqual(["installed-copy", "mcp-claude", "mcp-codex", "mcp-desktop"]);
    expect(updateStepsFor([], all).steps).toEqual([]);
    expect(updateStepsFor(["apps/mcp/server.ts"], profile({ uses: "chat" })).steps).toEqual([]);
  });

  it("says the intent reader is gone when its setup script is deleted", () => {
    expect(updateStepsFor(["scripts/setup-reader.mjs"], chat).notes).toEqual([
      "The intent reader (Gemma) was removed (decision 40), so ./ethps no longer sets it up. Its downloads in .ethps-local/ can be deleted.",
    ]);
  });

  it("does nothing for parts this computer does not use", () => {
    const locks = ["packages/agent/uv.lock", "packages/security/document_reader/uv.lock"];
    expect(updateStepsFor(locks, profile({ uses: "claude", network: "anvil" }))).toEqual({ steps: ["installed-copy", "mcp-claude"], notes: [] });
    // Off Anvil the wallet page reads through the chat server, so its Python packages follow the lock file (#466).
    expect(updateStepsFor(locks, profile({ uses: "claude", network: "sepolia" }))).toEqual({ steps: ["python-deps", "installed-copy", "mcp-claude"], notes: [] });
  });

  it("tells the user to restart what runs the new code, and about changed settings", () => {
    const { notes } = updateStepsFor(["apps/mcp/server.ts", ".env.example"], chat);
    expect(notes.join(" ")).toMatch(/settings files changed/);
    expect(notes.join(" ")).toMatch(/Restart Claude Code/);
    expect(notes.join(" ")).toMatch(/ethps start/);
  });
});

describe("ethps settings files", () => {
  it("sets .env keys in place, appends missing ones and never changes a token already set", () => {
    const text = setEnvKeys("# c\nCHAT_TOKEN=abc\nVITE_NETWORK=\n", { VITE_NETWORK: "anvil", LLM_PROVIDER: "ollama" });
    expect(text).toBe("# c\nCHAT_TOKEN=abc\nVITE_NETWORK=anvil\n\n# Written by ./ethps setup\nLLM_PROVIDER=ollama\n");
    expect(parseEnv(text)).toMatchObject({ CHAT_TOKEN: "abc", VITE_NETWORK: "anvil" });
    let n = 0;
    const make = () => `tok-${++n}-xxxxxxxxxxxxxxxx`;
    expect(tokenValues({ CHAT_TOKEN: "mine-0123456789abcdef" }, [["CHAT_TOKEN", "VITE_CHAT_TOKEN"]], make)).toEqual({ VITE_CHAT_TOKEN: "mine-0123456789abcdef" }); // gitleaks:allow (made-up token)
    expect(tokenValues({ CHAT_TOKEN: "a", VITE_CHAT_TOKEN: "a" }, [["CHAT_TOKEN", "VITE_CHAT_TOKEN"]], make)).toEqual({});
  });

  it("writes a TOML key inside its table, adding the table when missing", () => {
    let t = setTomlKey("# mine\n[network]\nrpc_url = \"\"\n\n[model]\nprovider = \"ollama\"\n", "model", "provider", "anthropic");
    t = setTomlKey(t, "network", "name", "anvil");
    t = setTomlKey(t, "model.local", "name", 'qw"en');
    expect(getTomlKey(t, "model", "provider")).toBe("anthropic");
    expect(getTomlKey(t, "network", "name")).toBe("anvil");
    expect(getTomlKey(t, "network", "rpc_url")).toBe("");
    expect(getTomlKey(t, "model.local", "name")).toBe('qw"en');
    expect(t.match(/\[model\]/g)).toHaveLength(1);
  });

  it("reads a port without the settings loader, in the loader's order (a download has no packages)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ethps-port-"));
    const shared = join(dir, "ethps.toml");
    const local = join(dir, "ethps.local.toml");
    writeFileSync(shared, "[ports]\nweb = 5173\nollama = 11434 # the local model\n\n[fallback_ports]\nollama = [11435]\n");
    const files = [local, shared];
    expect(portWithoutPackages("ollama", { env: {}, dotEnv: {}, files })).toBe(11434);
    writeFileSync(local, "[ports]\nollama = 12000\n");
    expect(portWithoutPackages("ollama", { env: {}, dotEnv: {}, files })).toBe(12000);
    expect(portWithoutPackages("ollama", { env: { ETHPS_IGNORE_LOCAL_SETTINGS: "1" }, dotEnv: {}, files })).toBe(11434);
    expect(portWithoutPackages("ollama", { env: {}, dotEnv: { ETHPS_OLLAMA_PORT: "13000" }, files })).toBe(13000);
    expect(portWithoutPackages("ollama", { env: { ETHPS_OLLAMA_PORT: "14000" }, dotEnv: { ETHPS_OLLAMA_PORT: "13000" }, files })).toBe(14000);
    expect(getTomlInt("[fallback_ports]\nollama = [11435]\n", "fallback_ports", "ollama")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("registers plain node only when the user's own PATH finds this Node", () => {
    const empty = mkdtempSync(join(tmpdir(), "ethps-path-"));
    // A new Mac: the launcher put Node's folder on PATH, but the user's PATH has no node.
    expect(nodeCommand(empty)).toBe(process.execPath);
    const bin = mkdtempSync(join(tmpdir(), "ethps-bin-"));
    symlinkSync(process.execPath, join(bin, "node"));
    expect(nodeCommand(`${empty}:${bin}`)).toBe("node");
    // Another Node first on the user's PATH: the full path of this one.
    expect(nodeCommand(bin, "/somewhere/else/node")).toBe("/somewhere/else/node");
  });

  it("adds the Codex tool timeout inside the ethps table only once", () => {
    const before = '[mcp_servers.ethps]\ncommand = "node"\n\n[other]\nx = 1\n';
    const after = withCodexTimeout(before);
    expect(after).toBe('[mcp_servers.ethps]\ntool_timeout_sec = 120\ncommand = "node"\n\n[other]\nx = 1\n');
    expect(withCodexTimeout(after)).toBe(after);
    expect(withCodexTimeout("[other]\n")).toBe("[other]\n");
  });
});

describe("ethps MetaMask detection", () => {
  it("finds MetaMask in a Chromium profile and in Firefox, and nothing in an empty home", () => {
    const home = mkdtempSync(join(tmpdir(), "ethps-mm-"));
    const dirs = browserDirs("linux", home, {});
    expect(findMetaMask(dirs)).toEqual([]);
    mkdirSync(join(home, ".config", "BraveSoftware", "Brave-Browser", "Profile 2", "Extensions", CHROME_STORE_ID), { recursive: true });
    mkdirSync(join(home, ".mozilla", "firefox", "abc.default", "extensions"), { recursive: true });
    writeFileSync(join(home, ".mozilla", "firefox", "abc.default", "extensions", `${FIREFOX_ID}.xpi`), "");
    expect(findMetaMask(dirs).sort()).toEqual(["Brave", "Firefox"]);
  });

  it("looks in the right places on Windows and macOS", () => {
    expect(browserDirs("win32", "C:\\Users\\u", { LOCALAPPDATA: "L", APPDATA: "R" }).chromium[0]).toEqual(["Chrome", join("L", "Google", "Chrome", "User Data")]);
    expect(browserDirs("darwin", "/Users/u", {}).firefox[0]).toBe(join("/Users/u", "Library", "Application Support", "Firefox", "Profiles"));
  });
});

describe("ethps arguments", () => {
  it("reads the command and options, with or without =", () => {
    expect(parseArgs(["setup", "--use", "claude,chat", "--network=anvil", "--yes", "--documents"])).toEqual({
      command: "setup",
      flags: { use: "claude,chat", network: "anvil", yes: true, documents: true },
      args: [],
    });
    expect(parseArgs(["model", "openrouter", "--name", "openai/gpt-4o-mini", "--yes"])).toEqual({
      command: "model",
      flags: { name: "openai/gpt-4o-mini", yes: true },
      args: ["openrouter"],
    });
    expect(parseArgs(["--version"]).command).toBe("version");
    expect(parseArgs([]).command).toBe("help");
  });
});
