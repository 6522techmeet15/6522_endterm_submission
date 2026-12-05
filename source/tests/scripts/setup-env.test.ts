import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM script without type declarations
import { fillTokens, newToken } from "../../scripts/setup-env.mjs";
// @ts-expect-error: plain ESM script without type declarations
import { parseEnv } from "../../scripts/ethps/config.mjs";

let n = 0;
const fake = () => `token-${++n}-aaaaaaaaaaaaaaaa`;

describe("setup-env", () => {
  it("fills every token in .env.example, with the same value on each side of a pair, and keeps the comments", () => {
    n = 0;
    const example = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    const { text, set } = fillTokens(example, fake);
    const env = parseEnv(text);
    expect(set).toEqual(["CHAT_TOKEN", "VITE_CHAT_TOKEN", "READER_TOKEN", "VITE_READER_TOKEN", "DOCUMENT_STORE_TOKEN"]);
    expect(env.CHAT_TOKEN).toBe(env.VITE_CHAT_TOKEN);
    expect(env.READER_TOKEN).toBe(env.VITE_READER_TOKEN);
    expect(env.CHAT_TOKEN).not.toBe(env.READER_TOKEN);
    // Between the reader and the chat server only: no page copy.
    expect(env.DOCUMENT_STORE_TOKEN).not.toBe(env.READER_TOKEN);
    expect(Object.keys(env).filter((k) => k.includes("DOCUMENT_STORE"))).toEqual(["DOCUMENT_STORE_TOKEN"]);
    expect(text.split("\n").length).toBe(example.split("\n").length);
    expect(text).toContain("# Same value as CHAT_TOKEN");
  });

  it("never changes a value that is set, and copies one side of a pair to the other", () => {
    const { text, set } = fillTokens("CHAT_TOKEN=mine-1234567890abcdef\nVITE_CHAT_TOKEN=\nVITE_READER_TOKEN=page-1234567890abcd\nLLM_API_KEY=k\n", fake);
    expect(set).toEqual(["VITE_CHAT_TOKEN", "READER_TOKEN", "DOCUMENT_STORE_TOKEN"]);
    expect(parseEnv(text)).toMatchObject({
      CHAT_TOKEN: "mine-1234567890abcdef",
      VITE_CHAT_TOKEN: "mine-1234567890abcdef",
      VITE_READER_TOKEN: "page-1234567890abcd",
      READER_TOKEN: "page-1234567890abcd",
      LLM_API_KEY: "k",
    });
  });

  it("changes nothing when every token is set", () => {
    const before = "CHAT_TOKEN=a1234567890123456\nVITE_CHAT_TOKEN=a1234567890123456\nREADER_TOKEN=b1234567890123456\nVITE_READER_TOKEN=b1234567890123456\nDOCUMENT_STORE_TOKEN=c1234567890123456\n";
    expect(fillTokens(before, fake)).toEqual({ text: before, set: [] });
  });

  it("makes tokens long enough for the servers (16+ characters, URL-safe)", () => {
    expect(newToken()).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it(".env.example has no comment after a value (the loaders would read it as part of the value)", () => {
    const example = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    for (const [key, value] of Object.entries(parseEnv(example))) expect(value, key).toBe("");
  });
});
