import { describe as group, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs script
import { describe, main } from "../../scripts/reader-check.mjs";

const settings = { "ports.document_reader": 8001, "ports.chat_server": 8000 };
const env = { READER_TOKEN: "READER-SECRET-1", CHAT_TOKEN: "CHAT-SECRET-2" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ID = "a".repeat(32);

group("pnpm reader:check", () => {
  it("a FLAG link is checked, continued, read and its throwaway chat deleted", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const answers = [
      reply(200, { documentId: ID, verdict: "FLAG", isolation: "wasm", reputation: "not_run", findings: [{ severity: "flag", reason: "external styles" }], removed: { hiddenItems: 2 } }),
      reply(200, { verdict: "FLAG", confirmed: true }),
      reply(200, { pages: 1, fields: [{ name: "payee_name", value: "Asha" }, { name: "amount", value: "0.0001" }] }),
      reply(200, { deleted: false }),
    ];
    const lines: string[] = [];
    const code = await main(["https://rentry.co/x"], {
      log: (l: string) => lines.push(l),
      env,
      settings,
      chatId: "reader-check-test",
      fetchImpl: async (url: string, init: RequestInit) => (calls.push({ url, headers: init.headers as Record<string, string>, body: init.body as string }), answers.shift()!),
    });
    expect(code).toBe(0);
    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:8001/links",
      `http://127.0.0.1:8000/documents/${ID}/continue`,
      `http://127.0.0.1:8000/documents/${ID}/read`,
      "http://127.0.0.1:8000/chats/reader-check-test",
    ]);
    expect(calls[0]!.headers["X-Chat-Id"]).toBe("reader-check-test");
    expect(JSON.parse(calls[2]!.body)).toEqual({ userRequest: "pay this invoice" });
    expect(calls[3]!.body).toBeUndefined();
    expect(lines).toContain("  found payee_name: Asha");
    expect(lines).toContain("  no payee address: payable only to an address or contact the user gives");
    expect(lines.join("\n")).not.toMatch(/READER-SECRET-1|CHAT-SECRET-2/); // tokens are never printed
  });

  it("a REJECT is not read, but its chat is still deleted; missing tokens or link say what to do", async () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const urls: string[] = [];
    const fetchImpl = async (url: string) => (urls.push(url), reply(200, url.endsWith("/links") ? { documentId: ID, verdict: "REJECT", findings: [] } : { deleted: false }));
    expect(await main(["https://x.example"], { log, env, settings, fetchImpl })).toBe(0);
    expect(urls.map((u) => u.split("/").slice(3).join("/"))).toEqual(["links", expect.stringMatching(/^chats\/reader-check-[0-9a-f]{12}$/)]);
    expect(lines).toContain("Stopped: a REJECT is stored without text and never reaches the assistant.");
    expect(await main(["not a link"], { log, env, settings, fetchImpl })).toBe(1);
    expect(await main(["https://x.example"], { log, env: { READER_TOKEN: "r" }, settings, fetchImpl })).toBe(1);
    expect(lines.at(-1)).toContain("CHAT_TOKEN is not set");
  });

  it("a failed call names the code and the fix", () => {
    expect(describe("check", 502, { error: { code: "STORE_UNAVAILABLE" } })[0]).toContain("chat server did not store it");
    expect(describe("read", 200, { pages: 1, fields: [] })).toContain("  no payment details found by code");
  });
});
