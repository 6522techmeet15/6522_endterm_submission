import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSettingsCache, loadSettings, pageSettings, REPO_ROOT, schema, SettingsError } from "../../../packages/shared/config/settings.mjs";

const COMMITTED = { env: {}, ignoreLocal: true } as const;

/** A temporary repo root with a copy of ethps.toml and, optionally, an ethps.local.toml. */
function tempRoot(local?: string): string {
  const root = mkdtempSync(join(tmpdir(), "ethps-settings-"));
  copyFileSync(join(REPO_ROOT, "ethps.toml"), join(root, "ethps.toml"));
  if (local !== undefined) writeFileSync(join(root, "ethps.local.toml"), local);
  clearSettingsCache();
  return root;
}

describe("ethps.toml", () => {
  it("is complete and valid, and defaults to Sepolia", () => {
    const s = loadSettings(COMMITTED);
    expect(s["network.name"]).toBe("sepolia");
    expect(s["ports.chat_server"]).toBe(8000);
    expect(s["wallet.default_limit_eth"]).toBe("1");
    expect(s["model.local.think"]).toBe(false);
  });

  it("settings.d.mts lists exactly the schema's keys", () => {
    const dts = readFileSync(new URL("../../../packages/shared/config/settings.d.mts", import.meta.url), "utf8");
    const typed = [...dts.matchAll(/^ {2}readonly "([a-z0-9_.]+)":/gm)].map((m) => m[1]);
    expect(typed.sort()).toEqual(Object.keys(schema().settings).sort());
  });

  it("gives the page only page settings, and none of them looks like a secret", () => {
    const page = pageSettings(loadSettings(COMMITTED));
    const keys = Object.keys(page);
    expect(keys).toContain("network.name");
    expect(keys).toContain("ports.chat_server");
    expect(keys).toEqual(expect.arrayContaining(["agent.max_tool_rounds", "agent.max_tool_calls_per_round"]));
    expect(keys).not.toContain("model.provider");
    expect(keys).not.toContain("model.base_url");
    expect(keys).not.toContain("web.origins");
    for (const key of keys) expect(key).not.toMatch(/token|secret|password|api_?key|(^|[._])key$/);
  });
});

describe("precedence", () => {
  it("environment over ethps.local.toml over ethps.toml", () => {
    const root = tempRoot("[ports]\nchat_server = 8100\n");
    expect(loadSettings({ root, env: {}, ignoreLocal: false })["ports.chat_server"]).toBe(8100);
    expect(loadSettings({ root, env: { ETHPS_CHAT_PORT: "8200" }, ignoreLocal: false })["ports.chat_server"]).toBe(8200);
    expect(loadSettings({ root, env: {}, ignoreLocal: true })["ports.chat_server"]).toBe(8000);
  });

  it("treats an empty variable as unset, and takes the first listed name", () => {
    expect(loadSettings({ ...COMMITTED, env: { LLM_MAX_TOKENS: "" } })["model.max_tokens"]).toBe(0);
    expect(loadSettings({ ...COMMITTED, env: { VITE_NETWORK: "ANVIL" } })["network.name"]).toBe("anvil");
    expect(loadSettings({ ...COMMITTED, env: { VITE_NETWORK: "anvil", ETHPS_NETWORK: "sepolia" } })["network.name"]).toBe("sepolia");
  });

  it.each([
    ["true", true],
    [" ON ", true],
    ["verbose", false],
  ])("ETHPS_DEBUG=%j keeps its old meaning", (raw, expected) => {
    expect(loadSettings({ ...COMMITTED, env: { ETHPS_DEBUG: raw } })["app.debug"]).toBe(expected);
  });
});

describe("refused values", () => {
  it.each([
    ["ETHPS_CHAT_PORT", "80", "between 1024 and 65535"],
    ["ETHPS_CHAT_PORT", "eighty", "whole number"],
    ["LLM_PROVIDER", "gpt", "must be one of"],
    ["ETHPS_ALLOWED_ORIGINS", "*", 'not "*"'],
    ["ETHPS_ALLOWED_ORIGINS", "localhost:5173", "http:// or https://"],
    ["LOCAL_MODEL_THINK", "maybe", "true, false or auto"],
    ["VITE_NETWORK", "mainnet", "must be one of"],
  ])("%s=%j names the variable and the fix", (name, raw, fragment) => {
    let error: unknown;
    try {
      loadSettings({ ...COMMITTED, env: { [name]: raw } });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SettingsError);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).toContain(fragment);
    expect((error as Error).message).toContain("then restart");
  });

  it.each([
    ["[rate_limits]\nmax_concurrent_chats = 0\n", "between 1 and 16"],
    ["[wallet]\nswap_slippage_bps = 5000\n", "between 1 and 500"],
    ['[wallet]\nlimit_ceiling_eth = "1000"\n', "between 0.000001 and 100"],
    ["[wallet]\ndefault_limit_eth = 5\n", "number written as text"],
    ['[wallet]\ndefault_limit_eth = "50"\nlimit_ceiling_eth = "10"\n', "not be more than"],
    ['[app]\ndebug = "yes"\n', "true or false"],
    ["[web]\norigins = []\n", "at least one"],
    ["[agent]\nmax_turn = 3\n", "not a setting"],
    ['[model]\napi_key = "sk-not-real"\n', "looks like a secret"],
    ["[chat_server\n", "not valid TOML"],
  ])("ethps.local.toml %j is refused", (local, fragment) => {
    const root = tempRoot(local);
    expect(() => loadSettings({ root, env: {}, ignoreLocal: false })).toThrow(fragment);
  });

  it("refuses an ethps.toml with a setting missing", () => {
    const root = tempRoot();
    const path = join(root, "ethps.toml");
    writeFileSync(path, readFileSync(path, "utf8").replace("max_tool_rounds = 4\n", ""));
    expect(() => loadSettings({ root, env: {}, ignoreLocal: true })).toThrow("missing agent.max_tool_rounds");
  });
});

/** The Python loader, run with the system python3 (it only needs the standard library). */
function pythonSettings(env: Record<string, string>): Record<string, unknown> | null {
  const probe = spawnSync("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)"]);
  if (probe.status !== 0) return null;
  const script = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('settings', sys.argv[1])",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "print(json.dumps({k: m.get(k) for k in m.schema()['settings']}, default=str))",
  ].join("\n");
  const file = join(REPO_ROOT, "packages", "agent", "agent_core", "settings.py");
  const out = execFileSync("python3", ["-I", "-c", script, file], { env: { PATH: process.env.PATH ?? "", ETHPS_IGNORE_LOCAL_SETTINGS: "1", ...env } });
  return JSON.parse(out.toString()) as Record<string, unknown>;
}

describe("Python and Node read the same values", () => {
  it.each([{}, { ETHPS_NETWORK: "anvil", ETHPS_CHAT_PORT: "8123", LOCAL_MODEL_THINK: "auto", ETHPS_ALLOWED_ORIGINS: "http://a.test:1/, http://b.test:2" }])(
    "with environment %j",
    (env) => {
      const python = pythonSettings(env);
      if (python === null) return; // no Python 3.11+ here; CI's Python job runs the loader's own tests
      const node = loadSettings({ env, ignoreLocal: true });
      expect(python).toEqual(JSON.parse(JSON.stringify(node)));
    },
  );
});

describe("[ports] (#91)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fills {ports.NAME} in text settings with that port", () => {
    const s = loadSettings(COMMITTED);
    expect(s["web.origins"]).toEqual(["http://localhost:5173", "http://127.0.0.1:5173"]);
    expect(s["model.local.base_url"]).toBe("http://127.0.0.1:11434");
  });

  it("moves the settings that name a port when the port changes", () => {
    const s = loadSettings({ env: { ETHPS_WEB_PORT: "5200", ETHPS_OLLAMA_PORT: "11500" }, ignoreLocal: true });
    expect(s["web.origins"]).toEqual(["http://localhost:5200", "http://127.0.0.1:5200"]);
    expect(s["model.local.base_url"]).toBe("http://127.0.0.1:11500");
  });

  it("fills a port named in an environment value", () => {
    const s = loadSettings({ env: { ETHPS_ALLOWED_ORIGINS: "http://localhost:{ports.web}" }, ignoreLocal: true });
    expect(s["web.origins"]).toEqual(["http://localhost:5173"]);
  });

  it("refuses a name that is not a port, and lists the ones that are", () => {
    const root = tempRoot('[web]\norigins = ["http://localhost:{ports.nope}"]\n');
    expect(() => loadSettings({ root, env: {}, ignoreLocal: false })).toThrow(SettingsError);
    expect(() => loadSettings({ root, env: {}, ignoreLocal: false })).toThrow(/ethps\.local\.toml: web\.origins names \{ports\.nope\}.*\{ports\.web\}/);
  });

  it("refuses two services on one port, naming both", () => {
    const root = tempRoot("[ports]\nanvil = 8000\n");
    expect(() => loadSettings({ root, env: {}, ignoreLocal: false })).toThrow(/Every service needs its own port: ports\.chat_server and ports\.anvil are both 8000/);
  });

  it("reads the repository's .env like the Python servers: first line wins, quotes dropped, the shell wins", () => {
    const root = tempRoot();
    writeFileSync(join(root, ".env"), '# comment\nETHPS_ANVIL_PORT="8600"\nETHPS_ANVIL_PORT=8601\n');
    const shell = process.env.ETHPS_ANVIL_PORT;
    delete process.env.ETHPS_ANVIL_PORT;
    try {
      expect(loadSettings({ root, ignoreLocal: true })["ports.anvil"]).toBe(8600);
    } finally {
      if (shell !== undefined) process.env.ETHPS_ANVIL_PORT = shell;
    }
    vi.stubEnv("ETHPS_ANVIL_PORT", "8700");
    expect(loadSettings({ root, ignoreLocal: true })["ports.anvil"]).toBe(8700);
  });

  it("gives the page the ports it connects to, and not the others", () => {
    const keys = Object.keys(pageSettings(loadSettings(COMMITTED)));
    expect(keys).toEqual(expect.arrayContaining(["ports.chat_server", "ports.document_reader", "ports.anvil"]));
    expect(keys).not.toContain("ports.ollama");
    expect(keys).not.toContain("ports.mcp");
  });
});
