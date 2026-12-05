// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ModelMenu } from "@/features/model-picker/components/model-menu";
import { fireEvent, renderWithApp, screen, testServices, waitFor } from "../../../test-utils";

const catalog = {
  local: { ollama: "missing", ollamaModels: [], llamaServer: false, gguf: [] },
  cloud: { keys: { openrouter: true, anthropic: false, openai: false, gemini: false }, zkapi: "unreachable", zkapiModels: [] },
  default: { provider: "ollama", id: "qwen3:4b" },
  debug: false,
};
/** The model button, once the app-wide model (on this computer) has tried to load: it is disabled meanwhile. */
const modelButton = async () => {
  const button = screen.getByRole<HTMLButtonElement>("button", { name: /^Model:/ });
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
};
const modelsServer = (async (url: string | URL | Request) => {
  if (!String(url).endsWith("/models")) throw new TypeError("offline");
  return new Response(JSON.stringify(catalog), { status: 200 });
}) as typeof fetch;

describe("the chat box's model menu", () => {
  it("keeps a pin the route cannot run, but marks it and does not pick it", async () => {
    const { services } = await testServices(null, modelsServer);
    await services.models.refresh();
    services.models.setRoute("claude_cli");
    const { chat } = renderWithApp(<ModelMenu />, services);
    fireEvent.click(await modelButton());

    const gpt = await screen.findByRole("menuitemradio", { name: /GPT-6 Luna/ });
    expect((gpt as HTMLButtonElement).disabled).toBe(true);
    expect(gpt.textContent).toContain("Not on Claude CLI");
    const haiku = screen.getByRole("menuitemradio", { name: /Claude Haiku 5.5/ });
    expect((haiku as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(gpt);
    expect(chat.modelPick).toBeNull();
  });

  it("says so on the button when the chat's own model is not on the route chosen now, and keeps the pick", async () => {
    const { services } = await testServices(null, modelsServer);
    await services.models.refresh();
    const { chat } = renderWithApp(<ModelMenu />, services);
    chat.setModel({ provider: "openrouter", id: "openai/gpt-6-luna", effort: "low" });
    services.models.setRoute("claude_cli");

    const button = await modelButton();
    expect(button.getAttribute("aria-label")).toMatch(/^Model: GPT-6 Luna, Not on Claude CLI\./);
    expect(button.textContent).toContain("Not on Claude CLI");
    expect(chat.modelPick).toEqual({ provider: "openrouter", id: "openai/gpt-6-luna", effort: "low" });
    fireEvent.click(button);
    expect(screen.getByRole("menuitemradio", { name: /GPT-6 Luna/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("menuitem", { name: /Effort/ })).toBeNull();
  });

  it("names the app-wide hosted model on the button without the route: a chat without its own pick does not use the route", async () => {
    const zkapi = (async (url: string | URL | Request) => {
      if (!String(url).endsWith("/models")) throw new TypeError("offline");
      return new Response(JSON.stringify({ ...catalog, cloud: { ...catalog.cloud, zkapi: "ok", zkapiModels: ["anthropic/claude-haiku-4.5"] }, default: { provider: "zkapi", id: "anthropic/claude-haiku-4.5" } }), { status: 200 });
    }) as typeof fetch;
    const { services } = await testServices(null, zkapi);
    await services.models.refresh();
    services.models.setRoute("claude_cli");
    const { chat } = renderWithApp(<ModelMenu />, services);
    const button = await modelButton();
    expect(chat.modelPick).toBeNull();
    expect(button.textContent).not.toContain("Not on");
    expect(button.getAttribute("aria-label")).not.toContain("Not on");
  });
});

