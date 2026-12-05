import { describe, expect, it } from "vitest";
import {
  EMPTY_SETTINGS,
  MAX_PINS,
  movePin,
  parseSettings,
  pickOf,
  pinsOf,
  refOf,
  routeModels,
  routeRuns,
  switchNotice,
  togglePin,
  withRoute,
  type Catalog,
  type CloudRoute,
  type LocalEntry,
  type ModelRef,
} from "@/features/model-picker/lib/models";

const local = (id: string, size: number, usable = true): LocalEntry => ({ ref: { kind: "local", provider: "ollama", id }, size, usable });
const cloud = (id: string): ModelRef => ({ kind: "cloud", id });
const qwen: ModelRef = { kind: "local", provider: "ollama", id: "qwen3:4b" };

describe("the picker's list", () => {
  it("starts with up to three local models, recent first then smallest, and two hosted ones", () => {
    const entries = [local("big", 9), local("small", 1), local("mid", 5), local("tiny", 0.5), local("broken", 0, false)];
    const used = { ...EMPTY_SETTINGS, used: { "ollama:big": 10 } };
    expect(pinsOf(used, entries).map((r) => r.id)).toEqual(["big", "tiny", "small", "anthropic/claude-haiku-5.5", "openai/gpt-6-luna"]);
  });

  it("keeps the user's own list once they changed it", () => {
    expect(pinsOf({ ...EMPTY_SETTINGS, pins: [cloud("a/b")] }, [local("x", 1)])).toEqual([cloud("a/b")]);
  });

  it("holds at most five, and moves a row", () => {
    const five = ["a", "b", "c", "d", "e"].map((x) => cloud(`v/${x}`));
    expect(togglePin(five, cloud("v/f"))).toBeNull();
    expect(togglePin(five, cloud("v/a"))).toHaveLength(MAX_PINS - 1);
    expect(movePin(five, 0, 2).map((r) => r.id)).toEqual(["v/b", "v/c", "v/a", "v/d", "v/e"]);
  });
});

describe("picks", () => {
  it("sends a hosted model by the chosen route with its effort, and a local one with its thinking", () => {
    const settings = { ...EMPTY_SETTINGS, route: "zkapi" as const, effort: { "cloud:a/b": "high" as const }, think: { "ollama:qwen3:4b": true } };
    expect(pickOf(cloud("a/b"), settings)).toEqual({ provider: "zkapi", id: "a/b", effort: "high" });
    expect(pickOf(qwen, settings)).toEqual({ provider: "ollama", id: "qwen3:4b", think: true });
    expect(pickOf(cloud("c/d"), EMPTY_SETTINGS)).toEqual({ provider: "openrouter", id: "c/d", effort: "low" });
  });

  it("a saved hosted pick follows a later switch of route; a local one does not", () => {
    expect(withRoute({ provider: "openrouter", id: "a/b" }, "zkapi").provider).toBe("zkapi");
    expect(withRoute({ provider: "ollama", id: "qwen3:4b" }, "zkapi").provider).toBe("ollama");
  });

  it("runs the Claude models through the Claude CLI on its route, and never sends a model through another route", () => {
    const cli = { ...EMPTY_SETTINGS, route: "claude_cli" as const };
    expect(pickOf(cloud("anthropic/claude-haiku-5.5"), cli)).toEqual({ provider: "claude_cli", id: "haiku" });
    // Not one the Claude CLI runs: it still goes there (and fails there), never through OpenRouter unseen.
    expect(pickOf(cloud("openai/gpt-6-luna"), cli)).toEqual({ provider: "claude_cli", id: "openai/gpt-6-luna" });
    expect(withRoute({ provider: "openrouter", id: "openai/gpt-6-luna", effort: "low" }, "claude_cli").provider).toBe("claude_cli");
    // A saved Claude CLI chat follows a later switch of route, and back.
    expect(withRoute({ provider: "claude_cli", id: "sonnet" }, "openrouter")).toEqual({ provider: "openrouter", id: "anthropic/claude-sonnet-5.5" });
    expect(withRoute({ provider: "openrouter", id: "anthropic/claude-opus-5.5", effort: "high" }, "claude_cli")).toEqual({ provider: "claude_cli", id: "opus" });
    // An app-wide model on the Claude CLI is its Claude model, whatever name ethps.toml or .env gives it.
    expect(refOf({ provider: "claude_cli", id: "haiku" })).toEqual(cloud("anthropic/claude-haiku-5.5"));
    expect(refOf({ provider: "claude_cli", id: "claude-sonnet-5-5" })).toEqual(cloud("anthropic/claude-sonnet-5.5"));
    expect(parseSettings(JSON.stringify({ route: "claude_cli" })).route).toBe("claude_cli");
  });

  it("sends a company's own API its own id, with an effort only where it takes one", () => {
    const on = (route: CloudRoute) => ({ ...EMPTY_SETTINGS, route, effort: { "cloud:anthropic/claude-haiku-5.5": "high" as const } });
    expect(pickOf(cloud("anthropic/claude-haiku-5.5"), on("anthropic"))).toEqual({ provider: "anthropic", id: "claude-haiku-5-5", effort: "high" });
    expect(pickOf(cloud("openai/gpt-6.2-sol"), on("openai"))).toEqual({ provider: "openai", id: "gpt-6.2-sol", effort: "low" });
    expect(pickOf(cloud("google/gemini-4-neon"), on("gemini"))).toEqual({ provider: "gemini", id: "gemini-4-neon" });
    // Another company's model still goes there (and the chat server refuses it), never elsewhere unseen.
    expect(pickOf(cloud("openai/gpt-6-luna"), on("anthropic"))).toEqual({ provider: "anthropic", id: "openai/gpt-6-luna", effort: "low" });
    // A saved chat follows a later switch of route, both ways.
    expect(withRoute({ provider: "anthropic", id: "claude-opus-5-5", effort: "high" }, "openrouter")).toEqual({ provider: "openrouter", id: "anthropic/claude-opus-5.5", effort: "high" });
    expect(withRoute({ provider: "openrouter", id: "google/gemini-4-neon", effort: "high" }, "gemini")).toEqual({ provider: "gemini", id: "gemini-4-neon" });
    expect(refOf({ provider: "openai", id: "gpt-6-luna" })).toEqual(cloud("openai/gpt-6-luna"));
    // An app-wide model the picker does not list is shown by its id and runs as the app-wide model.
    expect(refOf({ provider: "gemini", id: "gemini-flash-lite-latest" })).toEqual({ kind: "app", id: "gemini-flash-lite-latest", local: false });
    expect(parseSettings(JSON.stringify({ route: "gemini" })).route).toBe("gemini");
    expect(parseSettings(JSON.stringify({ route: "toString" })).route).toBe("openrouter");
  });

  it("names the app-wide model, also one it can only run as the app-wide model", () => {
    expect(refOf({ provider: "ollama", id: "qwen3:8b" })).toEqual({ kind: "local", provider: "ollama", id: "qwen3:8b" });
    // An app default the picker cannot name a pick for: shown by its id, and picked as no pick (the app-wide model).
    const server = refOf({ provider: "local", id: "llama-3.1-8b" })!;
    expect(server).toEqual({ kind: "app", id: "llama-3.1-8b", local: true });
    expect(pickOf(server, EMPTY_SETTINGS)).toBeNull();
    expect(switchNotice(qwen, server)).toBeNull(); // still on this computer
    expect(parseSettings(JSON.stringify({ last: server })).last).toEqual(server);
    expect(parseSettings(JSON.stringify({ appModel: "cloud:a/b" })).appModel).toBe("cloud:a/b");
  });
});

const catalog = (zkapi: string, zkapiModels: readonly string[]): Catalog => ({
  local: { ollama: "missing", ollamaModels: [], llamaServer: false, gguf: [] },
  cloud: { keys: { openrouter: false, anthropic: false, openai: false, gemini: false }, zkapi, zkapiModels },
  default: { provider: "ollama", id: "qwen3:4b" },
  debug: false,
});

describe("what each route offers", () => {
  const ids = (route: CloudRoute, c: Catalog | null, added: string[] = []) => routeModels(route, c, added).map((g) => [g.company, g.ids, g.added]);

  it("OpenRouter: the listed models by company, then the added ids", () => {
    const groups = ids("openrouter", null, ["meta/llama-5"]);
    expect(groups.map((g) => g[0])).toEqual(["Anthropic", "OpenAI", "Google", "Added"]);
    expect(groups.at(-1)).toEqual(["Added", ["meta/llama-5"], true]);
    expect(ids("openrouter", null).map((g) => g[0])).toEqual(["Anthropic", "OpenAI", "Google"]);
  });

  it("a company's own API: only its listed models, never an added one", () => {
    expect(ids("anthropic", null, ["anthropic/claude-opus-4.5"])).toEqual([["Anthropic", ["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5"], false]]);
    expect(ids("openai", null).map((g) => g[0])).toEqual(["OpenAI"]);
    expect(ids("gemini", null)).toEqual([["Google", ["google/gemini-4-neon", "google/gemini-4-hydrogen", "google/gemini-3.8-flash"], false]]);
    expect(routeRuns("gemini", "google/gemini-4-neon", null)).toBe(true);
    expect(routeRuns("gemini", "openai/gpt-6-luna", null)).toBe(false);
    expect(routeRuns("openai", "openai/gpt-unlisted", null)).toBe(false);
  });

  it("the Claude CLI: only its three models, never an added one", () => {
    expect(ids("claude_cli", null, ["meta/llama-5"])).toEqual([["Anthropic", ["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5"], false]]);
  });

  it("zkAPI: what its client reports, by company where known, and nothing while it does not answer", () => {
    const served = catalog("ok", ["openai/gpt-6-luna", "meta/llama-5", "anthropic/claude-haiku-5.5", "mock-model"]);
    expect(ids("zkapi", served, ["x/y"])).toEqual([
      ["OpenAI", ["openai/gpt-6-luna"], false],
      ["meta", ["meta/llama-5"], false],
      ["Anthropic", ["anthropic/claude-haiku-5.5"], false],
      ["Other", ["mock-model"], false],
    ]);
    expect(ids("zkapi", catalog("unreachable", []))).toEqual([]);
    expect(ids("zkapi", null)).toEqual([]);
  });

  it("says whether a route runs an id", () => {
    expect(routeRuns("openrouter", "meta/llama-5", null)).toBe(true);
    expect(routeRuns("claude_cli", "anthropic/claude-haiku-5.5", null)).toBe(true);
    expect(routeRuns("claude_cli", "openai/gpt-6-luna", null)).toBe(false);
    expect(routeRuns("claude_cli", "toString", null)).toBe(false);
    expect(routeRuns("zkapi", "meta/llama-5", catalog("ok", ["meta/llama-5"]))).toBe(true);
    expect(routeRuns("zkapi", "openai/gpt-6-luna", catalog("ok", ["meta/llama-5"]))).toBe(false);
    // A client that does not answer has not said: picking it opens the card with the client's state.
    expect(routeRuns("zkapi", "openai/gpt-6-luna", catalog("unreachable", []))).toBe(true);
  });
});

describe("switch notices", () => {
  it("says who reads the chat when it leaves this computer, and that a hosted model starts fresh", () => {
    expect(switchNotice(qwen, cloud("anthropic/claude-opus-5.5"))).toMatch(/nothing cached. It goes to Anthropic, with names, addresses and amounts masked/);
    expect(switchNotice(cloud("anthropic/claude-opus-5.5"), cloud("openai/gpt-6-luna"))).toMatch(/nothing cached/);
    expect(switchNotice(cloud("openai/gpt-6-luna"), qwen)).toBeNull();
    expect(switchNotice(qwen, qwen)).toBeNull();
  });
});

describe("saved lists", () => {
  it("reads each part on its own, dropping what does not fit", () => {
    const parsed = parseSettings(JSON.stringify({ pins: [qwen, { kind: "x" }], added: ["a/b", 3], effort: { k: "max", j: "medium" }, route: "nope" }));
    expect(parsed.pins).toEqual([qwen]);
    expect(parsed.added).toEqual(["a/b"]);
    expect(parsed.effort).toEqual({ j: "medium" });
    expect(parsed.route).toBe("openrouter");
    expect(parseSettings("not json")).toEqual(EMPTY_SETTINGS);
  });
});
