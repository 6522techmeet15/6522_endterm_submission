import { describe, expect, it, vi } from "vitest";
import { isSavedKey, SAVED_KEYS, ServerStorage, type BrowserStorage } from "@/lib/server-storage";
import { memoryState } from "../test-utils";

const URL = "http://127.0.0.1:8000/state";
const PROPOSALS = "ethps.proposals.v1";
const AUTOMATIC = "ethps.automation.enabled.v1";
const CURRENT = "ethps.current-session.v1";

function browser(values: Record<string, string> = {}): BrowserStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(values));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
  };
}

/** The chat server's /state over a Map; `down` makes it unreachable, `refuse` refuses every change. */
function server(initial: Record<string, string> = {}) {
  const state = memoryState();
  for (const [k, v] of Object.entries(initial)) state.values.set(k, v);
  const seen: { method: string; url: string; headers: Record<string, string> }[] = [];
  const control = { down: false, refuse: false };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push({ method: init?.method ?? "GET", url, headers: (init?.headers ?? {}) as Record<string, string> });
    if (control.down) throw new TypeError("offline");
    if (control.refuse && init?.method) return new Response(JSON.stringify({ error: "The value is too large to save." }), { status: 413 });
    return state.handle(url, init)!;
  }) as typeof fetch;
  return { values: state.values, seen, control, fetchImpl };
}

describe("ServerStorage", () => {
  it("reads every saved value once, with the chat token, and sends each change on", async () => {
    const s = server({ [PROPOSALS]: "[1]", "ethps.unknown.v1": "ignored" });
    const storage = await ServerStorage.load(URL, "tok-0123456789abcdef", s.fetchImpl, null, []);
    expect(storage.loadError).toBeNull();
    expect(storage.getItem(PROPOSALS)).toBe("[1]");
    expect(storage.getItem("ethps.unknown.v1")).toBeNull();
    storage.setItem(AUTOMATIC, "on");
    storage.removeItem(PROPOSALS);
    expect(storage.getItem(AUTOMATIC)).toBe("on"); // at once, before the server answered
    await storage.saved();
    expect(Object.fromEntries(s.values)).toEqual({ [AUTOMATIC]: "on", "ethps.unknown.v1": "ignored" });
    expect(s.seen.every((r) => r.headers["X-Chat-Token"] === "tok-0123456789abcdef")).toBe(true);
  });

  it("sends only the newest value of a key that changes quickly", async () => {
    const s = server();
    const storage = await ServerStorage.load(URL, "t", s.fetchImpl, null, []);
    for (const v of ["1", "2", "3", "4"]) storage.setItem(PROPOSALS, v);
    await storage.saved();
    expect(s.values.get(PROPOSALS)).toBe("4");
    expect(s.seen.filter((r) => r.method === "PUT").length).toBeLessThanOrEqual(2);
  });

  it("refuses a key the server would not keep, so a store treats it like blocked storage", async () => {
    const storage = await ServerStorage.load(URL, "t", server().fetchImpl, null, []);
    expect(() => storage.setItem("ethps.contacts.v1.anvil", "[]")).toThrow(/not a saved key/);
    expect(SAVED_KEYS.every(isSavedKey)).toBe(true);
    expect(isSavedKey("ethps.limit-orders.sepolia.v1")).toBe(true);
    expect(isSavedKey("ethps.limit-orders.Bad!.v1")).toBe(false);
  });

  it("when the values could not be read, nothing is sent, so the server's copy is never written over", async () => {
    const s = server({ [PROPOSALS]: "[1]" });
    s.control.down = true;
    const storage = await ServerStorage.load(URL, "t", s.fetchImpl, null, []);
    expect(storage.loadError).toMatch(/could not be loaded from the chat server.*Start it/);
    s.control.down = false;
    storage.setItem(PROPOSALS, "[]");
    expect(storage.getItem(PROPOSALS)).toBe("[]"); // until a reload
    await storage.saved();
    expect(s.values.get(PROPOSALS)).toBe("[1]");
    expect(s.seen.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("a change the server refuses is reported once, and again only after a change was saved", async () => {
    const s = server();
    const storage = await ServerStorage.load(URL, "t", s.fetchImpl, null, []);
    const onError = vi.fn();
    storage.onError = onError;
    s.control.refuse = true;
    storage.setItem(PROPOSALS, "[1]");
    await storage.saved();
    storage.setItem(AUTOMATIC, "on");
    await storage.saved();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("A change could not be saved, so it lasts until you reload the page: The value is too large to save.");
    s.control.refuse = false;
    storage.setItem(AUTOMATIC, "off");
    await storage.saved();
    s.control.down = true;
    storage.setItem(AUTOMATIC, "on");
    await storage.saved();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenLastCalledWith(expect.stringMatching(/Could not reach the chat server/));
  });

  it("on the first load moves this browser's values to the server, keeping the server's own, and empties the browser", async () => {
    const s = server({ [AUTOMATIC]: "on" });
    const local = browser({
      [PROPOSALS]: "[1]",
      [AUTOMATIC]: "off", // the server's value wins
      [CURRENT]: "c1", // kept
      "ethps.contacts.v1.anvil": "[]", // no longer kept in the browser: removed, not sent
      "ethps.contacts.pending.v1.anvil": "1",
      "ethps.chat-sessions.v1": "[]",
      "other-site-key": "x", // not the page's
    });
    const storage = await ServerStorage.load(URL, "t", s.fetchImpl, local, [CURRENT]);
    expect(storage.getItem(PROPOSALS)).toBe("[1]");
    expect(storage.getItem(AUTOMATIC)).toBe("on");
    expect(Object.fromEntries(s.values)).toEqual({ [PROPOSALS]: "[1]", [AUTOMATIC]: "on" });
    expect([...local.data.keys()].sort()).toEqual([CURRENT, "other-site-key"]);
  });

  it("a value the server would not take stays in the browser, to be tried again on the next load", async () => {
    const s = server();
    s.control.refuse = true;
    const local = browser({ [PROPOSALS]: "[1]" });
    const storage = await ServerStorage.load(URL, "t", s.fetchImpl, local, []);
    expect(local.data.get(PROPOSALS)).toBe("[1]");
    expect(storage.getItem(PROPOSALS)).toBeNull();
  });
});
