import lists from "../../contracts/detection/bip39-wordlists.json" with { type: "json" };
import { Wordlist } from "ethers";

/**
 * The ten BIP-39 word lists, from the file the chat server reads too (packages/contracts/detection/bip39-wordlists.json).
 *
 * Not ethers' `wordlists`: ethers' package.json maps them to an English-only module for browsers, so in the page Vite
 * builds, a Spanish or Japanese phrase would go unseen (Vitest runs in Node, where ethers has all ten, so tests alone
 * would not show it). tests/core/privacy/bip39-lists.test.ts checks the file against ethers' lists.
 */
class SharedWordlist extends Wordlist {
  readonly #words: readonly string[];
  readonly #index: ReadonlyMap<string, number>;

  constructor(locale: string, words: readonly string[]) {
    super(locale);
    this.#words = words;
    this.#index = new Map(words.map((word, i) => [word.normalize("NFKD"), i]));
  }

  getWord(index: number): string {
    const word = this.#words[index];
    if (word === undefined) throw new RangeError(`no word ${index} in the BIP-39 ${this.locale} list`);
    return word;
  }

  /** ethers looks words up in NFKD (Mnemonic.fromPhrase); the file has them in NFC. */
  getWordIndex(word: string): number {
    return this.#index.get(word.normalize("NFKD")) ?? -1;
  }
}

/** In the file's order: cz, en, es, fr, it, pt, ja, ko, zh_cn, zh_tw. */
export const BIP39_WORDLISTS: readonly Wordlist[] = Object.entries(lists as Record<string, string[]>).map(
  ([locale, words]) => new SharedWordlist(locale, words),
);
