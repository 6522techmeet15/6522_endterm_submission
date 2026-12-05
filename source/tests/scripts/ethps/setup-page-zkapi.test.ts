// @vitest-environment jsdom
// The setup page's zkAPI password field (#510), in the page itself (scripts/ethps/setup-page/setup.js) against a fake
// setup server. The server's own check is in setup-page.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";

const STATE = {
  version: "1.2.3",
  saved: null,
  finished: true,
  existing: null,
  found: { claude: false, codex: false },
  uses: [{ id: "chat", label: "the chat page" }],
  networks: ["sepolia"],
  models: ["ollama", "openrouter", "zkapi"].map((id) => ({ id, label: id })),
  localModels: [],
  defaultLocalModel: "qwen3:4b",
  keys: { openrouter: false },
  zkapi: { supported: true, passwordSaved: false },
  extras: {},
  job: null,
};
const DONE = { running: false, ok: true, steps: [], afters: [], chat: false };

/** Loads the page with a fake server: `install` answers each install; every call is recorded. */
async function open(state: Record<string, unknown>, install: (body: Record<string, unknown>) => [number, unknown] = () => [202, { accepted: true }]) {
  vi.resetModules();
  document.body.innerHTML = '<main id="setup"></main>';
  window.location.hash = "#token";
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let installed = false;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = url.replace("/api/", "");
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    calls.push({ path, body });
    const [status, json] = path === "install" ? install(body) : [200, { ...state, job: installed ? DONE : null }];
    if (path === "install" && status === 202) installed = true;
    return new Response(JSON.stringify(json), { status });
  });
  await import("../../../scripts/ethps/setup-page/setup.js");
  await vi.waitFor(() => expect(document.querySelector("main")!.textContent).toMatch(/How will you use ETHPS|already installed|did not finish/));
  return { calls, installs: () => calls.filter((c) => c.path === "install") };
}

const field = () => document.getElementById("zkapi-password") as HTMLInputElement;
const fieldShown = () => !(field().closest("label") as HTMLLabelElement).hidden;
const pick = (model: string) => {
  const radio = document.querySelector(`input[name=model][value=${model}]`) as HTMLInputElement;
  radio.checked = true;
  radio.dispatchEvent(new Event("change", { bubbles: true }));
};
const click = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!.click();
const message = () => document.querySelector("p.error[role=alert]")?.textContent ?? "";
/** Setup ran: the page asked for its state once more and shows the end (nothing is left to run after the test). */
const ended = () => vi.waitFor(() => expect(document.querySelector("main")!.textContent).toMatch(/ETHPS is set up/));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the setup page's zkAPI password (#510)", () => {
  it("shows the field as required under zkAPI, puts the cursor in it, and does not install without it", async () => {
    const { installs } = await open(STATE);
    expect(fieldShown()).toBe(false);
    pick("zkapi");
    expect(fieldShown()).toBe(true);
    expect(document.getElementById("zkapi-label")!.textContent).toBe("zkAPI Sepolia access password (required)");
    expect(document.activeElement).toBe(field());
    (document.activeElement as HTMLElement).blur();
    click("Install");
    await vi.waitFor(() => expect(message()).toMatch(/needs its Sepolia access password/));
    expect(document.activeElement).toBe(field());
    expect(installs()).toEqual([]);
    field().value = " secret ";
    click("Install");
    await vi.waitFor(() => expect(installs()).toHaveLength(1));
    expect(installs()[0]!.body).toMatchObject({ model: "zkapi", zkapiPassword: "secret" });
    await ended();
  });

  it("does not ask again once a password is saved", async () => {
    const { installs } = await open({ ...STATE, zkapi: { supported: true, passwordSaved: true } });
    pick("zkapi");
    expect(document.getElementById("zkapi-label")!.textContent).toMatch(/saved; paste one only to replace it/);
    expect(document.activeElement).not.toBe(field());
    click("Install");
    await vi.waitFor(() => expect(installs()).toHaveLength(1));
    expect(installs()[0]!.body).toMatchObject({ model: "zkapi", zkapiPassword: "" });
    await ended();
  });

  it("an upgrade of a zkAPI setup without a saved password opens the choices with the field", async () => {
    const saved = { uses: ["chat"], network: "sepolia", model: "zkapi", documents: false };
    const refusal = { error: "PASSWORD_NEEDED", message: "zkAPI needs its Sepolia access password: paste it in the password field under the model choices." };
    const { installs } = await open({ ...STATE, saved, existing: { id: "x", version: "1.2.2" } }, (body) => (body.upgrade ? [400, refusal] : [202, { accepted: true }]));
    click("Upgrade to 1.2.3");
    await vi.waitFor(() => expect(message()).toBe(refusal.message));
    expect(fieldShown()).toBe(true);
    expect(document.activeElement).toBe(field());
    field().value = "secret";
    click("Install");
    await vi.waitFor(() => expect(installs()).toHaveLength(2));
    expect(installs()[1]!.body).toMatchObject({ model: "zkapi", zkapiPassword: "secret" });
    await ended();
  });
});
