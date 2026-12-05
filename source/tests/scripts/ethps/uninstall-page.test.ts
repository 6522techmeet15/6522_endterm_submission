// The uninstall page: `ethps uninstall-page`, which the Uninstall ETHPS files run. Its steps are fakes here:
// uninstall.test.ts tests the real ones in a throwaway home.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM scripts without type declarations
import { createSetupServer, PAGE_HEADERS } from "../../../scripts/ethps/setup-page.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { uninstallRoutes } from "../../../scripts/ethps/uninstall-page.mjs";

const TOKEN = "u".repeat(32);
const servers: { close(): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

type Options = { removeSettings: boolean; removeContacts: boolean; removeChats: boolean; removeModels: string[]; removeTools: string[] };
type OnStep = (id: string, state: string, text: string) => void;

const fakeSteps = (options: Options) => [
  { id: "stop", label: "Stop ETHPS if it runs" },
  { id: "installed-copy", label: "Remove the installed copies" },
  ...options.removeModels.map((m) => ({ id: `model:${m}`, label: `Remove the model ${m}` })),
  ...options.removeTools.map((t) => ({ id: `tool:${t}`, label: `Remove ${t}` })),
  ...(options.removeSettings || options.removeContacts || options.removeChats ? [{ id: "data", label: "Remove your data" }] : []),
];

async function serve(extra: Record<string, unknown> = {}, index = "uninstall.html") {
  const routes = uninstallRoutes({ quit: () => {}, state: (job: unknown) => ({ present: true, job }), steps: fakeSteps, ...extra });
  const server = createSetupServer({ token: TOKEN, routes, index });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body: unknown = {}) =>
    fetch(`${base}/api/${path}`, { method: "POST", headers: { Origin: base, "X-Control-Token": TOKEN, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { base, call };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("the uninstall page's server", () => {
  it("serves the uninstall page at / with the setup page's CSP, and its scripts", async () => {
    const { base } = await serve();
    const page = await fetch(`${base}/`);
    expect(page.headers.get("content-security-policy")).toBe(PAGE_HEADERS["Content-Security-Policy"]);
    expect(await page.text()).toContain('<script type="module" src="/uninstall.js">');
    for (const file of ["/uninstall.js", "/page.js", "/setup.css"]) expect((await fetch(`${base}${file}`)).status).toBe(200);
    expect((await fetch(`${base}/uninstall-page.mjs`)).status).toBe(404);
    // The setup page's server keeps its own page at /.
    const setup = await serve({}, "index.html");
    expect(await (await fetch(`${setup.base}/`)).text()).toContain('<script type="module" src="/setup.js">');
  });

  it("answers the API only with this run's token", async () => {
    const { base } = await serve();
    const wrong = await fetch(`${base}/api/state`, { method: "POST", headers: { Origin: base, "X-Control-Token": "wrong" }, body: "{}" });
    expect(wrong.status).toBe(403);
  });
});

describe("the uninstall page's API", () => {
  it("lists the steps for the choices, keeping everything that is not ticked", async () => {
    const { call } = await serve();
    const ids = async (body: unknown) => ((await (await call("plan", body)).json()) as { rows: { id: string }[] }).rows.map((r) => r.id);
    expect(await ids({})).toEqual(["stop", "installed-copy"]);
    expect(await ids({ removeChats: true, removeModels: ["llama3.1:8b"], removeTools: ["ollama", "nonsense"] })).toEqual(["stop", "installed-copy", "model:llama3.1:8b", "tool:ollama", "data"]);
    // A model list entry that is not an Ollama name is dropped.
    expect(await ids({ removeModels: ["x; rm -rf ~"] })).toEqual(["stop", "installed-copy"]);
    // The older options still work: keepSettings false is all the data, removeTools true every tool.
    expect(await ids({ keepSettings: false, removeTools: true })).toEqual(["stop", "installed-copy", "tool:ollama", "tool:foundry", "tool:uv", "tool:node", "data"]);
    // Anything but a real false keeps them.
    expect(await ids({ keepSettings: "no" })).toEqual(["stop", "installed-copy"]);
  });

  it("runs the uninstall in the background, reports each step, and runs it only once", async () => {
    const runs: Options[] = [];
    let finish: (v: unknown) => void = () => {};
    const run = (options: Options, onStep: OnStep) => {
      runs.push(options);
      onStep("stop", "done", "");
      onStep("installed-copy", "running", "");
      return new Promise((resolve) => (finish = resolve));
    };
    const { call } = await serve({ run });
    expect((await call("uninstall", { keepSettings: false })).status).toBe(202);
    expect(runs).toEqual([{ removeSettings: true, removeContacts: true, removeChats: true, removeModels: [], removeTools: [] }]);
    const running = (await (await call("state")).json()) as { job: { running: boolean; steps: { id: string; state: string }[] } };
    expect(running.job.running).toBe(true);
    expect(running.job.steps.map((s) => `${s.id}=${s.state}`)).toEqual(["stop=done", "installed-copy=running", "data=todo"]);
    expect((await call("uninstall")).status).toBe(409);

    finish({ ok: false, manual: ["Run: claude plugin marketplace remove helloworld"], later: ["Node goes later."] });
    await settle();
    const done = (await (await call("state")).json()) as { job: Record<string, unknown> };
    expect(done.job).toMatchObject({ running: false, ok: false, keepSettings: false, later: "Node goes later." });
    const again = await call("uninstall");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { message: string }).message).toMatch(/already uninstalled/);
  });

  it("says so in plain words when the uninstall breaks", async () => {
    const { call } = await serve({ run: async () => Promise.reject(new Error("boom")) });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      await call("uninstall");
      await settle();
    } finally {
      console.error = original;
    }
    const { job } = (await (await call("state")).json()) as { job: { ok: boolean; error: string } };
    expect(job.ok).toBe(false);
    expect(job.error).toMatch(/double-click Uninstall ETHPS again/);
    expect(errors).toHaveLength(1);
  });

  it("closes when asked", async () => {
    let quit = 0;
    const { call } = await serve({ quit: () => quit++ });
    await call("quit");
    await new Promise((r) => setTimeout(r, 150));
    expect(quit).toBe(1);
  });
});

describe("the Uninstall ETHPS files", () => {
  const root = new URL("../../../", import.meta.url);
  const read = (name: string) => readFileSync(new URL(name, root), "utf8");

  it("open the uninstall page", () => {
    for (const name of ["Uninstall ETHPS.sh", "Uninstall ETHPS.command"]) {
      expect(read(name)).toMatch(/^#!\/bin\/sh\n/);
      expect(read(name)).toContain("sh ./ethps uninstall-page");
      expect(read(name)).not.toContain("\r");
    }
    expect(read("Uninstall ETHPS.cmd")).toMatch(/call "%~dp0ethps\.cmd" uninstall-page\r?\nif errorlevel 1 pause/);
  });
});
