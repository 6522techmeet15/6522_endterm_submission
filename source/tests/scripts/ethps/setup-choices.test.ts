// Setup page choices and options (#326): Gemini, optional settings, the light-client check.
import { describe, expect, it } from "vitest";
import { componentsFor, normalizeProfile } from "../../../scripts/ethps/plan.mjs";
import { extrasFrom } from "../../../scripts/ethps/setup-page.mjs";
import { planModel } from "../../../scripts/ethps/switch.mjs";

const profile = (raw: Record<string, unknown>) => {
  const r = normalizeProfile(raw);
  if (!r.ok) throw new Error(r.problems.join(" "));
  return r.profile;
};

describe("Gemini", () => {
  it("is a model choice that needs its key", () => {
    const ids = componentsFor(profile({ uses: "chat", network: "sepolia", model: "gemini" }));
    expect(ids).toContain("api-key-gemini");
    expect(ids).not.toContain("ollama");
  });
  it("takes only Gemini model ids, and keeps a Gemini one already set", () => {
    expect(planModel("gemini").choices).toEqual({ provider: "gemini", model: "" });
    expect(planModel("gemini", undefined, "gemini-2.5-pro").choices?.model).toBe("gemini-2.5-pro");
    expect(planModel("gemini", undefined, "openai/gpt-4o-mini").choices?.model).toBe("");
    expect(planModel("gemini", "claude-haiku-4-5").ok).toBe(false);
  });
});

describe("the light-client check", () => {
  it("runs only on a network with a light client", () => {
    expect(componentsFor(profile({ uses: "chat", network: "sepolia", model: "openrouter" }))).toContain("light-client-nodes");
    expect(componentsFor(profile({ uses: "chat", network: "anvil", model: "openrouter" }))).not.toContain("light-client-nodes");
  });
});

describe("optional settings", () => {
  it("saves only filled, valid fields", () => {
    expect(extrasFrom({ extras: { ETHERSCAN_API_KEY: " ABCDEFGH12 ", VITE_RPC_URL: "", LLM_PROXY_URL: "socks5h://127.0.0.1:9050" } })).toEqual({
      ok: true,
      values: { ETHERSCAN_API_KEY: "ABCDEFGH12", LLM_PROXY_URL: "socks5h://127.0.0.1:9050" },
    });
    expect(extrasFrom({})).toEqual({ ok: true, values: {} });
  });
  it("refuses a proxy that would leak names, and odd values", () => {
    expect(extrasFrom({ extras: { LLM_PROXY_URL: "socks5://127.0.0.1:9050" } }).ok).toBe(false);
    expect(extrasFrom({ extras: { VITE_RPC_URL: "javascript:alert(1)" } }).ok).toBe(false);
    expect(extrasFrom({ extras: { SAFE_BROWSING_API_KEY: "has space in it" } }).ok).toBe(false);
  });
  it("ignores names it does not know", () => {
    expect(extrasFrom({ extras: { CHAT_TOKEN: "x".repeat(20) } })).toEqual({ ok: true, values: {} });
  });
});

describe("a download installs its packages once (#330)", () => {
  it("installs packages only into the installed copy", () => {
    const p = profile({ uses: "chat", network: "sepolia", model: "openrouter", documents: true });
    const fromDownload = componentsFor(p, { download: true });
    for (const id of ["js-deps", "python-deps", "document-reader"]) expect(fromDownload).not.toContain(id);
    expect(fromDownload).toContain("installed-copy");
    expect(componentsFor(p)).toEqual(expect.arrayContaining(["js-deps", "python-deps", "document-reader"]));
  });
});
