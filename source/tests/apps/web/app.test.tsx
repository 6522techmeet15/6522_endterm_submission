// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { App } from "@/App";
import { act, fireEvent, memoryChats, renderWithApp, screen, testServices, waitFor, withHealth, within } from "./test-utils";

/** The app with one saved chat; `wallet: true` gives it a connected test wallet. */
async function renderApp({ wallet = false } = {}) {
  sessionStorage.clear(); // a new browser tab
  const chats = memoryChats();
  chats.chats.set("s1", { id: "s1", title: "Send 0.01 ETH to Rahul", renamed: false, createdAt: 1, updatedAt: 1, entries: [] });
  const { services } = await testServices(wallet ? undefined : null, withHealth((async () => Promise.reject(new TypeError("offline"))) as typeof fetch, chats));
  renderWithApp(<App />, services);
  await act(() => services.start());
  await act(async () => {
    await services.sessions.store.refresh();
    services.sessions.changes.notify();
  });
  return services;
}

const openChats = () => fireEvent.click(screen.getByRole("button", { name: "Chats" }));

describe("App shell", () => {
  it("has the top bar: Home, Activity, People, Settings and the chats, but no debug view outside debug mode", async () => {
    await renderApp();
    const nav = screen.getByRole("navigation", { name: "Main" });
    for (const name of ["Home", "Activity", "People"]) expect(within(nav).getByRole("button", { name })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: "Home" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Agent communication" })).toBeNull();
    openChats();
    const chats = screen.getByRole("navigation", { name: "Chats" });
    expect(within(chats).getByRole("button", { name: "New chat" })).toBeTruthy();
    expect(within(chats).getByText("Send 0.01 ETH to Rahul")).toBeTruthy();
  });

  it("debug mode only: the top bar switches between the chat and Agent communication", async () => {
    const services = await renderApp();
    expect(screen.queryByRole("group", { name: "Chat view" })).toBeNull();
    act(() => {
      services.debug.enabled = true;
      services.debug.changes.notify();
    });
    const toggle = screen.getByRole("group", { name: "Chat view" });
    fireEvent.click(within(toggle).getByRole("button", { name: "Agent communication" }));
    expect(await screen.findByRole("heading", { name: "Agent communication" })).toBeTruthy();
    // No chat started yet: Chat goes Home rather than to an empty chat.
    await act(async () => fireEvent.click(within(toggle).getByRole("button", { name: "Chat" })));
    expect(screen.getByRole("button", { name: "Home" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("heading", { name: "Agent communication" })).toBeNull();
  });

  it("opens a view from the top bar and deletes a saved chat only after asking", async () => {
    const services = await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(screen.getByRole("button", { name: "People" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    openChats();
    fireEvent.click(screen.getByRole("button", { name: "Delete this chat" }));
    expect(services.sessions.store.list()).toHaveLength(1);
    const ask = screen.getByRole("group", { name: "Delete Send 0.01 ETH to Rahul?" });
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(services.sessions.store.list()).toHaveLength(1);
    expect(screen.queryByRole("group", { name: /^Delete / })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete this chat" }));
    fireEvent.click(within(screen.getByRole("group", { name: /^Delete / })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(services.sessions.store.list()).toEqual([]));
    expect(await screen.findByText("No saved chats")).toBeTruthy();
  });

  it("renames a saved chat; Esc leaves the name as it was", async () => {
    const services = await renderApp();
    openChats();
    fireEvent.click(screen.getByRole("button", { name: "Rename this chat" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Chat name" }), { key: "Escape" });
    expect(services.sessions.store.list()[0]?.title).toBe("Send 0.01 ETH to Rahul");

    fireEvent.click(screen.getByRole("button", { name: "Rename this chat" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Chat name" }), { target: { value: "  Rent  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(services.sessions.store.list()[0]).toMatchObject({ title: "Rent", renamed: true }));
    expect(await screen.findByText("Rent")).toBeTruthy();
  });

  it("Activity and Settings are pages; the gear marks Settings as the open page", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(screen.getByRole("heading", { name: "Activity" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
  });

  it("a message on Home grows the Chat tab and moves there; the chat stays in it, Home keeps no thread, the tab outlives a reload until New chat folds it away", async () => {
    await renderApp();
    const nav = () => screen.getByRole("navigation", { name: "Main" });
    expect(within(nav()).queryByRole("button", { name: "Chat" })).toBeNull();
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "hello there" } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    await waitFor(() => expect(within(nav()).getByRole("button", { name: "Chat" }).getAttribute("aria-current")).toBe("page"));
    expect(document.getElementById("chat")!.textContent).toContain("hello there");

    fireEvent.click(within(nav()).getByRole("button", { name: "Activity" }));
    fireEvent.click(within(nav()).getByRole("button", { name: "Home" }));
    expect(document.getElementById("chat-empty")).not.toBeNull();
    expect(screen.queryByText("hello there")).toBeNull();
    // Typing on Home leaves the open chat for a new one; the Chat tab still opens on its own chat, never an empty one.
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "not sent" } });
    await act(async () => fireEvent.click(within(nav()).getByRole("button", { name: "Chat" })));
    await waitFor(() => expect(document.getElementById("chat")?.textContent).toContain("hello there"));
    expect(sessionStorage.getItem("ethps.chat-tab")).toBeTruthy(); // the Chat tab's chat, for a reload

    // New chat folds the Chat tab away and goes Home; a reload no longer has the tab.
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(within(nav()).getByRole("button", { name: "Home" }).getAttribute("aria-current")).toBe("page");
    await waitFor(() => expect(within(nav()).queryByRole("button", { name: "Chat" })).toBeNull());
    expect(sessionStorage.getItem("ethps.chat-tab")).toBeNull();
  });

  it("opens a saved chat from the chats drawer, which then closes", async () => {
    await renderApp();
    openChats();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Chats" })).getByRole("button", { name: /^Send 0.01 ETH to Rahul/ }));
    expect(screen.queryByRole("navigation", { name: "Chats" })).toBeNull();
  });

  it("Receive opens over Home with the address and the claim-link box", async () => {
    await renderApp({ wallet: true });
    fireEvent.click(await screen.findByRole("button", { name: "Receive" }));
    expect(screen.getByRole("dialog", { name: "Receive" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Receive a payment" })).toBeTruthy();
  });
});

describe("App notices", () => {
  /** The app with a connected test wallet on `chainId`, and its open chat. */
  async function renderShell(chainId?: number) {
    sessionStorage.clear();
    const { services, metamask } = await testServices(undefined, withHealth((async () => Promise.reject(new TypeError("offline"))) as typeof fetch));
    if (chainId) metamask.chainId = chainId;
    const { chat } = renderWithApp(<App />, services);
    await act(() => services.start());
    return { services, chat };
  }

  it("a settings notice is a toast on the page that is open and adds nothing to the chat", async () => {
    const { chat } = await renderShell();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("switch", { name: "Automatic payments" }));
    const toast = screen.getAllByRole("status").find((s) => s.classList.contains("toast"))!;
    expect(toast.textContent).toMatch(/^Automatic payments are on\./);
    expect(screen.getByRole("button", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    expect(chat.items.filter((i) => i.kind === "ethps")).toEqual([]);
    fireEvent.click(within(toast).getByRole("button", { name: "Close" }));
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("an error is announced as an alert", async () => {
    const { services } = await renderShell();
    act(() => services.notice("A change could not be saved, so it lasts until you reload the page.", "error"));
    expect(screen.getByRole("alert").dataset.tone).toBe("error");
  });

  it("the wrong-network bar shows on every page, not only above the chat", async () => {
    await renderShell(1);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("button", { name: "Switch network in your wallet" })).toBeTruthy();
  });
});
