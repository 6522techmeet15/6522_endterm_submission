// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ModelsCard } from "@/features/model-picker/components/models-card";
import type { CloudRoute } from "@/features/model-picker/lib/models";
import { fireEvent, renderWithApp, screen, testServices, waitFor, within } from "../../../test-utils";

/**
 * A chat server whose GET /models says the zkAPI client serves `zkapiModels` and only the OpenRouter key is saved;
 * POST /models/key saves the route's key (each body is kept in `saved`). Every other request is offline.
 */
const modelsServer = (zkapiModels: readonly string[], saved: unknown[] = []) => {
  const keys = { openrouter: true, anthropic: false, openai: false, gemini: false };
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/models/key")) {
      const body = JSON.parse(String(init?.body)) as { route: keyof typeof keys };
      saved.push(body);
      keys[body.route] = true;
      return new Response(JSON.stringify({ saved: true }), { status: 200 });
    }
    if (!String(url).endsWith("/models")) throw new TypeError("offline");
    const catalog = {
      local: { ollama: "missing", ollamaModels: [], llamaServer: false, gguf: [] },
      cloud: { keys, zkapi: zkapiModels.length ? "ok" : "unreachable", zkapiModels },
      default: { provider: "ollama", id: "qwen3:4b" },
      debug: false,
    };
    return new Response(JSON.stringify(catalog), { status: 200 });
  }) as typeof fetch;
};

async function renderCard(route: CloudRoute, zkapiModels: readonly string[] = [], saved: unknown[] = []) {
  const { services } = await testServices(null, modelsServer(zkapiModels, saved));
  await services.models.refresh();
  services.models.setRoute(route);
  services.models.openCard();
  const view = renderWithApp(<ModelsCard />, services);
  const listed = () => [...view.container.querySelectorAll("[data-cloud]")].map((li) => li.getAttribute("data-cloud"));
  return { services, chat: view.chat, listed };
}

describe("More models › Cloud lists only what the chosen route runs", () => {
  it("OpenRouter: the listed models and the added ones, with Add a model", async () => {
    const { services, listed } = await renderCard("openrouter");
    services.models.settings = { ...services.models.settings, added: ["meta/llama-5"] };
    services.models.changes.notify();
    expect(await screen.findByText("Added")).toBeTruthy();
    expect(listed()).toEqual(["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5", "openai/gpt-6.2-sol", "openai/gpt-6.1-terra", "openai/gpt-6-luna", "google/gemini-4-neon", "google/gemini-4-hydrogen", "google/gemini-3.8-flash", "meta/llama-5"]);
    expect(screen.getByRole("button", { name: "Add a model" })).toBeTruthy();
  });

  it("a Claude model picked on OpenRouter goes through OpenRouter: the route stays the one shown", async () => {
    const { services, chat } = await renderCard("openrouter");
    const haiku = within(document.querySelector<HTMLElement>('[data-cloud="anthropic/claude-haiku-5.5"]')!).getByRole<HTMLButtonElement>("button", { name: /^Claude Haiku 5.5/ });
    await waitFor(() => expect(haiku.disabled).toBe(false));
    fireEvent.click(haiku);
    await waitFor(() => expect(chat.modelPick).toEqual({ provider: "openrouter", id: "anthropic/claude-haiku-5.5", effort: "low" }));
    expect(services.models.settings.route).toBe("openrouter");
  });

  it("the Claude CLI: only its three models, no added ones and no Add a model", async () => {
    const { services, listed } = await renderCard("claude_cli");
    services.models.settings = { ...services.models.settings, added: ["meta/llama-5"] };
    services.models.changes.notify();
    expect(listed()).toEqual(["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5"]);
    expect(screen.queryByText("Added")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a model" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Effort for/ })).toBeNull();
  });

  it("Gemini: only Google's models, with no effort, no Add a model, and its own key field", async () => {
    const { listed } = await renderCard("gemini");
    expect(listed()).toEqual(["google/gemini-4-neon", "google/gemini-4-hydrogen", "google/gemini-3.8-flash"]);
    expect(screen.getByLabelText("Gemini API key")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Effort for/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a model" })).toBeNull();
  });

  it("a model picked on Anthropic before its key is saved waits for the key, then goes there by its own id", async () => {
    const saved: unknown[] = [];
    const { services, chat } = await renderCard("anthropic", [], saved);
    expect(screen.getByRole("button", { name: "Cloud models through: Anthropic" })).toBeTruthy();
    const haiku = within(document.querySelector<HTMLElement>('[data-cloud="anthropic/claude-haiku-5.5"]')!).getByRole<HTMLButtonElement>("button", { name: /^Claude Haiku 5.5/ });
    await waitFor(() => expect(haiku.disabled).toBe(false));
    fireEvent.click(haiku);
    const key = await screen.findByLabelText("Anthropic API key");
    expect(chat.modelPick).toBeNull();
    fireEvent.change(key, { target: { value: "sk-ant-test-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(chat.modelPick).toEqual({ provider: "anthropic", id: "claude-haiku-5-5", effort: "low" }));
    expect(saved).toEqual([{ route: "anthropic", key: "sk-ant-test-key" }]);
    expect(services.models.catalog?.cloud.keys?.anthropic).toBe(true);
  });

  it("a chat server started before keys were per route does not break the card", async () => {
    const { services } = await renderCard("openai");
    services.models.catalog = { ...services.models.catalog!, cloud: { zkapi: "unreachable", zkapiModels: [] } };
    services.models.changes.notify();
    expect(await screen.findByLabelText("OpenAI API key")).toBeTruthy();
  });

  it("choosing a route in the dropdown lists its models", async () => {
    const { services, listed } = await renderCard("openrouter");
    fireEvent.click(screen.getByRole("button", { name: "Cloud models through: OpenRouter" }));
    const list = screen.getByRole("listbox", { name: "Cloud models through" });
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["OpenRouter", "zkAPI", "Claude CLI", "Anthropic", "OpenAI", "Gemini"]);
    expect(within(list).getByRole("option", { selected: true }).textContent).toBe("OpenRouter");
    fireEvent.click(within(list).getByRole("option", { name: "OpenAI" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(services.models.settings.route).toBe("openai");
    await waitFor(() => expect(listed()).toEqual(["openai/gpt-6.2-sol", "openai/gpt-6.1-terra", "openai/gpt-6-luna"]));
  });

  it("zkAPI: what its client serves, by company; while it does not answer, how to start it", async () => {
    const { listed } = await renderCard("zkapi", ["openai/gpt-6-luna", "meta/llama-5"]);
    expect(listed()).toEqual(["openai/gpt-6-luna", "meta/llama-5"]);
    expect(screen.getByText("meta")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add a model" })).toBeNull();

    const down = await renderCard("zkapi");
    expect(down.listed()).toEqual([]);
    expect(screen.getByText(/Start the zkAPI client/)).toBeTruthy();
  });
});
