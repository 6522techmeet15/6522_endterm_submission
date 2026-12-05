/**
 * The page's BIP-39 lists (packages/core/privacy/bip39-lists.ts) come from the file the chat server reads,
 * packages/contracts/detection/bip39-wordlists.json, not from ethers: in a browser build ethers has English only, so a
 * Spanish or Japanese phrase would go unseen in the page (AU-002). Throwaway values only: phrases from fixed entropy.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Mnemonic, wordlists } from "ethers";
import { describe, expect, it } from "vitest";
import lists from "../../../packages/contracts/detection/bip39-wordlists.json" with { type: "json" };
import { BIP39_WORDLISTS } from "../../../packages/core/privacy/bip39-lists.js";

const LOCALES = Object.keys(wordlists) as (keyof typeof wordlists)[];
const ENTROPY = `0x${"5a".repeat(16)}`;

describe("the shared BIP-39 lists", () => {
  it("are ethers' ten lists, word for word", () => {
    const file = lists as Record<string, string[]>;
    expect(Object.keys(file).sort()).toEqual([...LOCALES].sort());
    for (const locale of LOCALES) {
      const ours = file[locale] ?? [];
      const list = wordlists[locale];
      if (!list) throw new Error(`ethers has no ${locale} list`);
      expect(ours.length, locale).toBe(2048);
      const theirs = Array.from({ length: 2048 }, (_, i) => list.getWord(i).normalize("NFKD"));
      expect(ours.map((w) => w.normalize("NFKD")), locale).toEqual(theirs);
    }
  });

  it("are all ten in the page, in the file's order", () => {
    expect(BIP39_WORDLISTS.map((l) => l.locale)).toEqual(Object.keys(lists));
  });

  it.each(LOCALES)("give a %s phrase the same seed as ethers' own list", (locale) => {
    const shared = BIP39_WORDLISTS.find((l) => l.locale === locale);
    if (!shared) throw new Error(`no ${locale} list`);
    const theirs = Mnemonic.fromEntropy(ENTROPY, null, wordlists[locale]);
    const ours = Mnemonic.fromPhrase(theirs.phrase, null, shared);
    expect(ours.entropy).toBe(theirs.entropy);
    expect(ours.computeSeed()).toBe(theirs.computeSeed());
  });

  // apps/web's contact-name warning uses ethers' English list on purpose: the browser build has that one.
  it("are the only lists the shared page code uses: nothing in packages/core takes ethers' `wordlists`", () => {
    const offenders: string[] = [];
    for (const file of readdirSync("packages/core", { recursive: true }) as string[]) {
      if (!/\.(ts|tsx)$/.test(file) || file.includes("node_modules")) continue;
      const text = readFileSync(join("packages/core", file), "utf8");
      if (/import\s*\{[^}]*\bwordlists\b[^}]*\}\s*from\s*["']ethers["']/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
