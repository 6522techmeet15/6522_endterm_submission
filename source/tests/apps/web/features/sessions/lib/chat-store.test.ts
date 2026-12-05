import { describe, expect, it } from "vitest";
import { ChatStore, chatTitle, cleanTitle, CURRENT_KEY, NEW_CHAT } from "@/features/sessions/lib/chat-store";
import type { Entry } from "@/features/sessions/lib/entries";
import type { KeyValueStorage } from "@/lib/utils";
import { memoryChats } from "../../../test-utils";

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

const KEY_HEX = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
const user = (redacted: string): Entry => ({ id: "u", turnId: "t", at: 1, kind: "user", redacted, status: "ok" });

function store(storage: KeyValueStorage | null = memoryStorage()) {
  const chats = memoryChats();
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => (seen.push({ url, ...(init ? { init } : {}) }), chats.handle(url, init) ?? new Response("{}", { status: 404 }))) as typeof fetch;
  return { store: new ChatStore("http://c/chats", "tok-0123456789abcdef", fetchImpl, storage), chats: chats.chats, seen };
}

describe("ChatStore", () => {
  it("creates, fills, reads, renames, lists and deletes chats through /chats, with the chat token", async () => {
    const { store: s, seen } = store();
    await s.create("c1", "First");
    await s.putEntry("c1", user("hello"));
    await s.putEntry("c1", { ...user("hello again"), id: "u" }); // the same id replaces it
    await s.update("c1", { title: "Renamed", renamed: true });
    const chat = await s.get("c1");
    expect(chat).toMatchObject({ id: "c1", title: "Renamed", renamed: true });
    expect(chat.entries).toEqual([user("hello again")]);
    await s.refresh();
    expect(s.list().map((c) => c.title)).toEqual(["Renamed"]);
    await s.remove("c1");
    expect(s.list()).toEqual([]);
    expect(seen.every((r) => (r.init?.headers as Record<string, string>)["X-Chat-Token"] === "tok-0123456789abcdef")).toBe(true);
  });

  it("a refused or unreachable request says what failed", async () => {
    const { store: s } = store();
    await expect(s.get("missing")).rejects.toThrow(/not saved on the chat server/);
    const down = new ChatStore("http://c/chats", "", (async () => Promise.reject(new TypeError("offline"))) as typeof fetch, null);
    await expect(down.create("c1", "x")).rejects.toThrow(/Could not reach the chat server/);
  });

  it("keeps only the open chat's id in this browser", () => {
    const storage = memoryStorage();
    const { store: s } = store(storage);
    s.setCurrent("c1");
    expect(s.current()).toBe("c1");
    expect([...storage.data.keys()]).toEqual([CURRENT_KEY]);
    s.setCurrent(null);
    expect(storage.data.size).toBe(0);
    expect(store(null).store.current()).toBeNull(); // storage blocked
  });
});

describe("chat titles", () => {
  it("come from the first message's words, shortened; otherwise New chat", () => {
    expect(chatTitle([])).toBe(NEW_CHAT);
    expect(chatTitle([user(`<document id="${"a".repeat(32)}" name="invoice.pdf"/>`)])).toBe("invoice.pdf");
    expect(chatTitle([user('<choice kind="amount">0.5 ETH</choice>')])).toBe("0.5 ETH");
    const long = chatTitle([user("x".repeat(100))]);
    expect(long).toHaveLength(58);
    expect(long.endsWith("…")).toBe(true);
  });

  it("a typed title never keeps a key", () => {
    expect(cleanTitle(`  my   key ${KEY_HEX} `)).toBe("my key [redacted]");
    expect(cleanTitle("   ")).toBeNull();
  });
});
