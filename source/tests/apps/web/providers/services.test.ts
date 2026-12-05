// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { MockEip1193Provider } from "../../../../tests/helpers/mock-eip1193.js";
import { CURRENT_KEY } from "@/features/sessions/lib/chat-store";
import { NETWORK } from "@/lib/config";
import { SAVED_KEYS } from "@/lib/server-storage";
import { directRelay } from "@/features/transfers/lib/automation";
import { createServices } from "@/providers/services";
import { RAHUL } from "../fixtures";
import { memoryState } from "../test-utils";

const offline = (async () => {
  throw new TypeError("offline");
}) as typeof fetch;

describe("services", () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as { ethereum?: unknown }).ethereum;
  });

  it("start() builds the controller over MetaMask and loads the saved contacts into the address book", async () => {
    Object.defineProperty(window, "ethereum", { value: Object.assign(new MockEip1193Provider(), { isMetaMask: true }), configurable: true });
    const services = await createServices(window, offline);
    services.storage.setItem("ethps.wallet-source.v1", "browser:injected"); // chosen on an earlier visit
    void services.contacts.save([{ name: "Rahul", address: RAHUL } as never]);
    expect(services.addressBook.entries().map((e) => e.name)).toEqual(["Rahul"]);

    await services.start();
    expect(services.core.error).toBeNull();
    expect(services.core.controller).not.toBeNull();
    expect(services.wallet.source).toBe("browser");
    expect(await services.core.controller!.getWalletInfo()).toMatchObject({ connected: true });
  });

  it("after the first load this browser's localStorage holds only the open chat's id; everything else is on the chat server", async () => {
    Object.defineProperty(window, "ethereum", { value: Object.assign(new MockEip1193Provider(), { isMetaMask: true }), configurable: true });
    // Every key the page kept in this browser before.
    const old = [...SAVED_KEYS, `ethps.limit-orders.${NETWORK.key}.v1`, `ethps.contacts.v1.${NETWORK.key}`, `ethps.contacts.pending.v1.${NETWORK.key}`, "ethps.chat-sessions.v1"];
    for (const key of old) localStorage.setItem(key, "{}");
    const saved = memoryState();
    const services = await createServices(window, (async (url: string, init?: RequestInit) => saved.handle(url, init) ?? offline(url, init)) as typeof fetch);
    await services.start();
    // Every store that saves something.
    services.settings.setLimit(10n ** 15n);
    services.settings.setBudgets([{ asset: "ETH", window: "day", amount: 10n ** 17n }]);
    services.settings.setAutomatic(true);
    await services.contacts.save([{ name: "Rahul", address: RAHUL } as never]);
    services.sessions.store.setCurrent("c1");
    await services.storage.saved();

    expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))).toEqual([CURRENT_KEY]);
    expect([...saved.values.keys()]).toEqual(expect.arrayContaining(["ethps.agent-limit.v1", "ethps.budgets.v1", "ethps.automation.enabled.v1", "ethps.proposals.v1", `ethps.limit-orders.${NETWORK.key}.v1`]));
    expect(saved.contacts.get(NETWORK.key)).toEqual([{ name: "Rahul", address: RAHUL }]);
  });

  it("without any wallet the page still starts, with nothing behind the provider", async () => {
    const services = await createServices(window, offline);
    await services.start();
    expect(services.wallet.browserAvailable).toBe(false);
    expect(services.wallet.source).toBeNull();
    expect(services.core.controller).not.toBeNull();
  });
});

it("tests never get the page tokens from a developer's .env, so page code cannot reach a real server", async () => {
  const { CHAT_TOKEN } = await import("@/lib/config");
  const { READER_TOKEN } = await import("@/features/documents/lib/documents");
  expect([CHAT_TOKEN, READER_TOKEN]).toEqual(["", ""]);
});

describe("services: the user's OK for direct wallet requests (#260)", () => {
  /** A chat server whose /health answers `state.now` for private_connection; null: no answer (restarting). */
  async function withPrivate(state: { now: string | null }) {
    const health = (async (url: string) => {
      if (!String(url).endsWith("/health") || state.now === null) throw new TypeError("offline");
      return Response.json({ status: "ok", private_connection: state.now });
    }) as typeof fetch;
    const services = await createServices(window, health);
    await services.model.refreshPrivate();
    return services;
  }

  it.each([["ok"], ["off"], [null]])("ends when /health says %s, so a later outage asks again", async (next) => {
    const state = { now: "down" as string | null };
    const { model } = await withPrivate(state);
    expect(model.privateConnection).toBe("down");
    model.allowDirectRelay();
    expect(directRelay.allowed).toBe(true);
    state.now = next;
    await model.refreshPrivate();
    expect(directRelay.allowed).toBe(false);
    expect(model.directRelay).toBe(false);
  });

  it("knows the private window from its URL, keeps it in this browser across a reload, and cleans the URL", async () => {
    localStorage.clear();
    window.history.replaceState(null, "", "/?private_window=1#x");
    const first = await withPrivate({ now: "ok" });
    expect(first.model.privateWindow).toBe(true);
    expect(window.location.search + window.location.hash).toBe("#x");
    const reloaded = await withPrivate({ now: "ok" }); // ServerStorage keeps the flag in the browser
    expect(reloaded.model.privateWindow).toBe(true);
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    expect((await withPrivate({ now: "ok" })).model.privateWindow).toBe(false);
  });

  it("stays on while the private connection is still down", async () => {
    const { model } = await withPrivate({ now: "down" });
    model.allowDirectRelay();
    await model.refreshPrivate();
    expect(directRelay.allowed).toBe(true);
    directRelay.allowed = false;
  });
});
