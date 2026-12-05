import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM scripts without type declarations
import { normalizeProfile } from "../../../scripts/ethps/plan.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { planModel, planProfile, planUses, stepsToInstall } from "../../../scripts/ethps/switch.mjs";

const profile = (raw: object) => normalizeProfile(raw).profile;

describe("ethps model: what switching writes (#162)", () => {
  it("Ollama: the provider, and the local model only when one is named", () => {
    expect(planModel("ollama")).toEqual({ ok: true, choices: { provider: "ollama" } });
    expect(planModel("Ollama", "llama3.2:3b")).toEqual({ ok: true, choices: { provider: "ollama", localModel: "llama3.2:3b" } });
  });

  it("OpenRouter and zkAPI need an OpenRouter id: the named one, the current one, or the default", () => {
    expect(planModel("openrouter", "anthropic/claude-haiku-4.5")).toEqual({ ok: true, choices: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" } });
    expect(planModel("zkapi", undefined, "anthropic/claude-haiku-4.5").choices.model).toBe("anthropic/claude-haiku-4.5");
    expect(planModel("openrouter", undefined, "claude-haiku-4-5").choices.model).toBe("openai/gpt-4o-mini"); // an Anthropic id doesn't carry over
    expect(planModel("zkapi", "gpt-4o-mini").ok).toBe(false);
  });

  it("refuses zkAPI on Windows (#580)", () => {
    expect(planModel("zkapi", undefined, "", true)).toEqual({ ok: false, problems: ["zkAPI is not supported on Windows. Choose another model."] });
    expect(planModel("zkapi", undefined, "", false).ok).toBe(true);
  });

  it("Anthropic takes its own ids and drops an OpenRouter one (empty = the server's default)", () => {
    expect(planModel("anthropic", undefined, "openai/gpt-4o-mini")).toEqual({ ok: true, choices: { provider: "anthropic", model: "" } });
    expect(planModel("anthropic", undefined, "claude-sonnet-4-5").choices.model).toBe("claude-sonnet-4-5");
    expect(planModel("anthropic", "openai/gpt-4o-mini").ok).toBe(false);
  });

  it("OpenAI takes its own ids, keeps a current OpenAI id and drops any other company's (#484)", () => {
    expect(planModel("openai", "gpt-6-luna")).toEqual({ ok: true, choices: { provider: "openai", model: "gpt-6-luna" } });
    expect(planModel("openai", undefined, "gpt-6-terra").choices.model).toBe("gpt-6-terra");
    expect(planModel("openai", undefined, "o3").choices.model).toBe("o3");
    expect(planModel("openai", undefined, "claude-haiku-5-5").choices.model).toBe("");
    expect(planModel("openai", undefined, "openai/gpt-4o-mini").choices.model).toBe("");
    expect(planModel("openai", "openai/gpt-4o-mini").ok).toBe(false);
  });

  it("refuses unknown choices, odd ids, and the developer-only claude_cli", () => {
    expect(planModel("gpt").problems[0]).toMatch(/ollama, openrouter, anthropic, openai, gemini, zkapi/);
    expect(planModel("ollama", "qwen3:8b; rm -rf ~").ok).toBe(false);
    expect(planModel("ollama", "--yes").ok).toBe(false);
    expect(planModel("claude_cli").problems[0]).toMatch(/developer testing only/);
  });
});

describe("ethps model / network: the profile after a switch (#162)", () => {
  it("changes only the one choice", () => {
    const chat = profile({ uses: "claude,chat", network: "sepolia", model: "ollama", documents: true });
    expect(planProfile(chat, { model: "anthropic" }).profile).toEqual({ ...chat, model: "anthropic" });
    expect(planProfile(chat, { network: "anvil" }).profile).toEqual({ ...chat, network: "anvil" });
  });

  it("a model needs the chat page; a network change works for every setup", () => {
    const claude = profile({ uses: "claude", network: "sepolia" });
    expect(planProfile(claude, { model: "ollama" }).problems[0]).toMatch(/only by the app's own chat page.*Claude Code use their own model/);
    expect(planProfile(claude, { network: "anvil" }).profile.network).toBe("anvil");
    expect(planProfile(claude, { network: "mainnet" }).ok).toBe(false);
  });
});

describe("ways of use (#327)", () => {
  const base = normalizeProfile({ uses: ["claude", "chat"], network: "sepolia", model: "ollama", documents: false }).profile!;

  it("adds and removes assistants, and says which", () => {
    const r = planUses(base, { uses: ["codex", "chat"] });
    expect(r.ok && [r.added, r.removed]).toEqual([["codex"], ["claude"]]);
  });
  it("turns on the document reader of a profile saved without it, but never off (#512)", () => {
    const on = planUses(base, { documents: true });
    expect(on.ok && on.profile.documents).toBe(true);
    expect(on.ok && on.profile.uses).toEqual(base.uses);
    const off = planUses(on.ok ? on.profile : base, { documents: false });
    expect(off).toMatchObject({ ok: false, problems: [expect.stringMatching(/can't be turned off/)] });
    // Changing the assistants keeps it as it is, on or (in an old profile) off.
    const kept = planUses(on.ok ? on.profile : base, { uses: ["codex", "chat"] });
    expect(kept.ok && kept.profile.documents).toBe(true);
  });
  it("keeps the model and network across a round trip", () => {
    const there = planUses(base, { uses: ["codex", "chat"] });
    const back = planUses(there.ok ? there.profile : base, { uses: ["claude", "chat"] });
    expect(back.ok && back.profile).toEqual(base);
  });
  it("refuses to turn off the chat page from the page, and an empty list", () => {
    expect(planUses(base, { uses: ["claude"] }, { fromPage: true }).ok).toBe(false);
    expect(planUses(base, { uses: ["claude"] }).ok).toBe(true);
    expect(planUses(base, { uses: [] }).ok).toBe(false);
  });
});

describe("model switches both ways (#327)", () => {
  it("keeps each provider's own model id when switching away and back", () => {
    expect(planModel("openrouter", undefined, "").choices).toEqual({ provider: "openrouter", model: "openai/gpt-4o-mini" });
    expect(planModel("ollama", undefined, "openai/gpt-4o-mini").choices).toEqual({ provider: "ollama" });
    expect(planModel("openrouter", undefined, "openai/gpt-4o-mini").choices?.model).toBe("openai/gpt-4o-mini");
    expect(planModel("anthropic", undefined, "openai/gpt-4o-mini").choices?.model).toBe("");
  });
  it("switches the network away and back to the same profile", () => {
    const p = normalizeProfile({ uses: ["chat"], network: "sepolia", model: "openrouter" }).profile!;
    const anvil = planProfile(p, { network: "anvil" });
    const back = planProfile(anvil.ok ? anvil.profile : p, { network: "sepolia" });
    expect(back.ok && back.profile).toEqual(p);
  });
});

describe("what a switch installs", () => {
  const row = (id: string, ok: boolean, optional = false) => ({ id, status: { ok }, c: { optional } });
  it("installs the zkAPI client when switching to zkapi, though its step is optional (it was skipped before)", () => {
    const rows = [row("uv", true), row("zkapi-client", false, true), row("document-reader", false, true), row("settings", false), row("metamask", false, true)];
    expect(stepsToInstall(rows).map((r: { id: string }) => r.id)).toEqual(["zkapi-client"]);
  });
  it("leaves the MCP clients to a change of uses, and skips what is already there", () => {
    const rows = [row("mcp-claude", false), row("ollama", false), row("ollama-model", true)];
    expect(stepsToInstall(rows).map((r: { id: string }) => r.id)).toEqual(["ollama"]);
    expect(stepsToInstall(rows, { withMcp: true }).map((r: { id: string }) => r.id)).toEqual(["mcp-claude", "ollama"]);
  });
});
