import { readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM scripts without type declarations
import { createSetupServer, PAGE_HEADERS, setupRoutes } from "../../../scripts/ethps/setup-page.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { installMissing } from "../../../scripts/ethps/components.mjs";

const TOKEN = "t".repeat(32);
const servers: { close(): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

type Routes = Record<string, (body: Record<string, unknown>) => unknown>;

async function serve(routes: Routes) {
  const server = createSetupServer({ token: TOKEN, routes });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const call = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/${path}`, {
      method: "POST",
      headers: { Origin: base, "X-Control-Token": TOKEN, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { base, port, call };
}

/** A raw request, so the Host header can be anything. */
function raw(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve) => request({ port, host: "127.0.0.1", path, headers: { Host: host } }, (res) => resolve(res.statusCode ?? 0)).end());
}

const fake = (extra: Record<string, unknown> = {}) =>
  setupRoutes({
    quit: () => {},
    state: (job: unknown) => ({ version: "0.2.0", job }),
    plan: async () => [{ id: "git", c: { label: "Git" }, status: { ok: true, detail: "2.43" } }],
    env: () => ({}),
    savedProfile: () => null,
    ...extra,
  });

describe("the setup page's server (#164)", () => {
  it("serves its page with a strict CSP, and nothing else", async () => {
    const { base, port } = await serve(fake());
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(PAGE_HEADERS["Content-Security-Policy"]);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(await page.text()).toContain('<script type="module" src="/setup.js">');
    expect((await fetch(`${base}/setup.js`)).headers.get("content-type")).toContain("text/javascript");
    expect((await fetch(`${base}/favicon.svg`)).status).toBe(200);
    expect((await fetch(`${base}/setup-page.mjs`)).status).toBe(404);
    expect(await raw(port, "/../../../ethps.toml", `127.0.0.1:${port}`)).toBe(404);
    expect(await raw(port, "/", "evil.test")).toBe(403);
  });

  it("answers the API only with this run's token, from its own page", async () => {
    const { call } = await serve(fake());
    expect((await call("state")).status).toBe(200);
    expect((await call("state", {}, { "X-Control-Token": "wrong" })).status).toBe(403);
    expect((await call("state", {}, { Origin: "http://evil.test" })).status).toBe(403);
    // GET is not an API method: a browser may leave Origin out of same-origin GETs.
    const { base } = await serve(fake());
    expect((await fetch(`${base}/api/state`, { headers: { Origin: base, "X-Control-Token": TOKEN } })).status).toBe(404);
  });
});

describe("the setup page's API", () => {
  it("shows the plan for valid answers and refuses wrong ones", async () => {
    const { call } = await serve(fake());
    const ok = await call("plan", { uses: ["claude"], network: "sepolia" });
    expect(await ok.json()).toEqual({ rows: [{ id: "git", label: "Git", ok: true, detail: "2.43", optional: false, downloadMb: 0 }] });
    const bad = await call("plan", { uses: ["fax"], network: "sepolia" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).message).toContain('"fax" is not a way to use ETHPS');
  });

  it("asks for a hosted model's API key, and refuses one that can't be right", async () => {
    const { call } = await serve(fake());
    const chat = { uses: ["chat"], network: "sepolia", model: "openrouter" };
    expect((await (await call("install", chat)).json()).error).toBe("KEY_NEEDED");
    expect((await (await call("install", { ...chat, apiKey: "has spaces in it" })).json()).error).toBe("BAD_KEY");
  });

  it("asks for zkAPI's access password where ETHPS installs its client, unless one is saved (#510)", async () => {
    const runs: unknown[] = [];
    const run = (_profile: unknown, _key: string, _onStep: unknown, _steps: unknown, _cancel: unknown, password: string) => {
      runs.push(password);
      return new Promise(() => {});
    };
    const chat = { uses: ["chat"], network: "sepolia", model: "zkapi" };
    const missing = await serve(fake({ run, zkapiClient: () => ({ supported: true, passwordSaved: false }) }));
    const refused = await (await missing.call("install", chat)).json();
    expect(refused).toMatchObject({ error: "PASSWORD_NEEDED", message: expect.stringContaining("password field") });
    expect(refused.message).not.toMatch(/Settings > System/);
    expect((await missing.call("install", { ...chat, zkapiPassword: "line\nbreak" })).status).toBe(400);
    expect((await missing.call("install", { ...chat, zkapiPassword: " the password " })).status).toBe(202);
    expect(runs).toEqual(["the password"]);
    // Saved already, no client for this computer (the user runs their own), or not the chat: nothing to ask.
    for (const [zk, body] of [[{ supported: true, passwordSaved: true }, chat], [{ supported: false, passwordSaved: false }, chat], [{ supported: true, passwordSaved: false }, { ...chat, uses: ["claude"] }]] as const) {
      const { call } = await serve(fake({ run, zkapiClient: () => zk }));
      expect((await call("install", body)).status).toBe(202);
    }
  });

  it("refuses zkAPI on Windows, chosen now or saved before, and tells the page why (#580)", async () => {
    const chat = { uses: ["chat"], network: "sepolia", model: "zkapi" };
    const zkapiClient = () => ({ supported: false, passwordSaved: false, unavailable: "zkAPI is not supported on Windows. Choose another model." });
    const { call } = await serve(fake({ run: () => new Promise(() => {}), zkapiClient, savedProfile: () => chat }));
    for (const [route, body] of [["plan", chat], ["install", chat], ["install", { upgrade: true }]] as const) {
      const r = await call(route, body);
      expect(r.status, `${route} ${JSON.stringify(body)}`).toBe(400);
      expect(await r.json()).toEqual({ error: "UNSUPPORTED", message: "zkAPI is not supported on Windows. Choose another model." });
    }
    expect((await call("install", { ...chat, model: "ollama" })).status).toBe(202);
  });

  it("runs setup in the background and reports each step; a second install waits", async () => {
    let finish: (v: { ok: boolean; afters: string[] }) => void = () => {};
    const runs: unknown[] = [];
    const run = (profile: unknown, apiKey: string, onStep: (id: string, s: string, t: string) => void, steps: (rows: unknown[]) => void) => {
      runs.push({ profile, apiKey });
      steps([
        { id: "git", label: "Git", ok: true, detail: "", optional: false },
        { id: "installed-copy", label: "Installed copy", ok: false, detail: "", optional: false },
      ]);
      onStep("installed-copy", "running", "");
      return new Promise((resolve) => (finish = resolve));
    };
    const { call } = await serve(fake({ run }));
    expect((await call("install", { uses: ["chat"], network: "anvil", model: "anthropic", apiKey: "sk-ant-test-0000" })).status).toBe(202);
    expect(runs).toEqual([{ profile: expect.objectContaining({ uses: ["chat"], network: "anvil", model: "anthropic" }), apiKey: "sk-ant-test-0000" }]);
    const during = (await (await call("state")).json()).job;
    expect(during).toMatchObject({ running: true, chat: true });
    expect(during.steps.map((s: { id: string; state: string }) => `${s.id}=${s.state}`)).toEqual(["git=ok", "installed-copy=running"]);
    expect((await call("install", { uses: ["claude"], network: "sepolia" })).status).toBe(409);
    finish({ ok: true, afters: ["Click the ETHPS icon."] });
    await new Promise((r) => setTimeout(r, 20));
    expect((await (await call("state")).json()).job).toMatchObject({ running: false, ok: true, afters: ["Click the ETHPS icon."] });
  });

  it("asks about Tor plainly: Tor must answer, a direct answer clears it, a typed proxy wins (#511)", async () => {
    const saved: Record<string, string>[] = [];
    const chat = { uses: ["chat"], network: "sepolia", model: "anthropic", apiKey: "sk-ant-test-0000" };
    const run = async () => ({ ok: true, afters: [] });
    const at = (found: number[], env: Record<string, string> = {}) => serve(fake({ run, findTor: async () => found, env: () => env, saveExtras: (v: Record<string, string>) => saved.push(v) }));

    expect(await (await (await at([9150])).call("tor")).json()).toEqual({ found: [9150] });

    const none = await at([]);
    const refused = await none.call("install", { ...chat, tor: "tor" });
    expect([refused.status, (await refused.json()).error]).toEqual([400, "NO_TOR"]);
    expect(saved).toEqual([]);

    expect((await (await at([9050, 9150])).call("install", { ...chat, tor: "tor" })).status).toBe(202);
    expect(saved.pop()).toEqual({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" });

    expect((await (await at([], { LLM_PROXY_URL: "socks5h://127.0.0.1:9050" })).call("install", { ...chat, tor: "direct" })).status).toBe(202);
    expect(saved.pop()).toEqual({ LLM_PROXY_URL: "" });

    expect((await (await at([9050])).call("install", { ...chat, tor: "tor", extras: { LLM_PROXY_URL: "https://proxy.test:8080" } })).status).toBe(202);
    expect(saved.pop()).toEqual({ LLM_PROXY_URL: "https://proxy.test:8080" });

    // Without the chat page there is nothing to route: the answer is ignored.
    expect((await (await at([])).call("install", { uses: ["claude"], network: "sepolia", tor: "tor" })).status).toBe(202);
    expect(saved).toEqual([]);
  });

  it("upgrades with the saved choices, and says so when there are none", async () => {
    const runs: unknown[] = [];
    const run = async (profile: unknown) => (runs.push(profile), { ok: true, afters: [] });
    const none = await serve(fake({ run }));
    expect((await (await none.call("install", { upgrade: true })).json()).message).toContain("no saved setup");
    const saved = await serve(fake({ run, savedProfile: () => ({ uses: ["codex"], network: "sepolia" }) }));
    expect((await saved.call("install", { upgrade: true })).status).toBe(202);
    expect(runs).toEqual([expect.objectContaining({ uses: ["codex"], network: "sepolia" })]);
  });

  it("opens the app and closes when asked", async () => {
    let opened = 0;
    let quit = 0;
    const { call } = await serve(fake({ open: () => (opened++, { ok: true }), quit: () => quit++ }));
    expect(await (await call("open")).json()).toEqual({ ok: true });
    await call("quit");
    await new Promise((r) => setTimeout(r, 150));
    expect([opened, quit]).toEqual([1, 1]);
  });
});

describe("the Install ETHPS files", () => {
  const root = new URL("../../../", import.meta.url);
  const read = (name: string) => readFileSync(new URL(name, root), "utf8");

  it("start the setup page, letting ./ethps install Node without a terminal question", () => {
    for (const name of ["Install ETHPS.sh", "Install ETHPS.command"]) {
      expect(read(name)).toMatch(/^#!\/bin\/sh\n/);
      expect(read(name)).toMatch(/ETHPS_INSTALL_NODE=yes (exec )?sh \.\/ethps setup-page/);
      expect(read(name)).not.toContain("\r");
    }
    expect(read("Install ETHPS.cmd")).toContain('set "ETHPS_INSTALL_NODE=yes"\r\ncall "%~dp0ethps.cmd" setup-page');
    expect(read("ethps")).toContain('if [ "${ETHPS_INSTALL_NODE:-}" = "yes" ]; then');
    expect(read("ethps.cmd")).toContain('if /i "%ETHPS_INSTALL_NODE%"=="yes" goto :download');
    // Node for this user from nodejs.org's zip, not winget (#325).
    expect(read("ethps.cmd")).not.toContain("winget install");
  });

  it.skipIf(process.platform === "win32")("can be double-clicked on macOS and Linux", () => {
    for (const name of ["Install ETHPS.sh", "Install ETHPS.command"]) expect(statSync(new URL(name, root)).mode & 0o111).not.toBe(0);
  });
});

describe("installMissing: a step that installs something can undo a later one", () => {
  type Status = { ok: boolean; detail?: string };
  const row = (id: string, initial: Status, check: () => Status, installs: string[]) => ({
    id,
    status: initial,
    c: { label: id, manual: `fix ${id}`, check: async () => check(), install: async () => (installs.push(id), true) },
  });

  it("checks the later steps again once something was installed (a new copy moves the MCP registration)", async () => {
    const installs: string[] = [];
    let copy = "old";
    const rows = [
      { ...row("installed-copy", { ok: false }, () => ({ ok: copy === "new" }), installs), c: { label: "copy", manual: "", check: async () => ({ ok: copy === "new" }), install: async () => ((copy = "new"), installs.push("installed-copy"), true) } },
      row("mcp-claude", { ok: true }, () => ({ ok: installs.includes("mcp-claude") }), installs),
      row("metamask", { ok: true }, () => ({ ok: true }), installs),
    ];
    const steps: string[] = [];
    expect(await installMissing(rows, { profile: {} }, (id: string, state: string) => steps.push(`${id}=${state}`))).toBe(true);
    expect(installs).toEqual(["installed-copy", "mcp-claude"]);
    expect(steps).toEqual(["installed-copy=running", "installed-copy=done", "mcp-claude=running", "mcp-claude=done"]);
  });

  it("checks nothing again when nothing was installed", async () => {
    let checks = 0;
    const rows = [row("a", { ok: true }, () => (checks++, { ok: true }), []), row("b", { ok: true }, () => (checks++, { ok: true }), [])];
    expect(await installMissing(rows, { profile: {} })).toBe(true);
    expect(checks).toBe(0);
  });
});
