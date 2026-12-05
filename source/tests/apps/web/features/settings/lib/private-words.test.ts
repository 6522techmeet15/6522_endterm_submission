import { describe, expect, it } from "vitest";
import { httpPrivateWords, MAX_PRIVATE_WORDS, parsePrivateWords } from "@/features/settings/lib/private-words";

describe("parsePrivateWords", () => {
  it("reads one word or phrase per line or comma, trimmed, without duplicates", () => {
    expect(parsePrivateWords(" Sharma \n Acme   Corp, pune\n\nsharma")).toEqual({ ok: true, words: ["Sharma", "Acme Corp", "pune"] });
    expect(parsePrivateWords("")).toEqual({ ok: true, words: [] });
  });

  it("refuses words the assistant must read, and words too short, too long or without a letter", () => {
    expect(parsePrivateWords("Sharma\nETH")).toMatchObject({ ok: false, message: expect.stringContaining("cannot be hidden") });
    expect(parsePrivateWords("USDC", ["USDC"])).toMatchObject({ ok: false });
    expect(parsePrivateWords("x")).toMatchObject({ ok: false });
    expect(parsePrivateWords("12345")).toMatchObject({ ok: false });
    expect(parsePrivateWords("a".repeat(41))).toMatchObject({ ok: false });
    expect(parsePrivateWords(Array.from({ length: MAX_PRIVATE_WORDS + 1 }, (_, i) => `word${i}`).join("\n"))).toMatchObject({ ok: false });
  });
});

describe("httpPrivateWords", () => {
  it("reads and replaces the list with the chat token", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    let saved: string[] = ["Sharma", 3 as unknown as string];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === "POST") saved = (JSON.parse(String(init.body)) as { words: string[] }).words;
      return new Response(JSON.stringify(init?.method === "POST" ? { saved: true } : { words: saved }), { status: 200 });
    }) as typeof fetch;
    const remote = httpPrivateWords("http://127.0.0.1:8000/private-words", "token-0123456789abcdef", fetchImpl);
    expect(await remote.load()).toEqual(["Sharma"]);
    await remote.save(["Acme Corp"]);
    expect(await remote.load()).toEqual(["Acme Corp"]);
    expect(calls.every((c) => (c.init?.headers as Record<string, string>)["X-Chat-Token"] === "token-0123456789abcdef")).toBe(true);
  });

  it("fails when the chat server refuses", async () => {
    const remote = httpPrivateWords("http://x/private-words", "t", (async () => new Response("{}", { status: 400 })) as typeof fetch);
    await expect(remote.save(["ETH"])).rejects.toThrow();
    await expect(remote.load()).rejects.toThrow();
  });
});
