/**
 * Layer 1 of the secret checker (packages/core/privacy/own-secret.ts, AU-002 and AU-009): the connected wallet's own
 * key or phrase, however it is written. Throwaway values only: a fixed fake key and phrases from fixed entropy.
 */
import { computeAddress, HDNodeWallet, Mnemonic, wordlists } from "ethers";
import { describe, expect, it } from "vitest";
import { ownSecret } from "../../../packages/core/privacy/index.js";
import { ACCOUNTS_PER_PHRASE, BUDGET, ownSecretCandidates } from "../../../packages/core/privacy/own-secret.js";

const KEY = "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
const OWN = computeAddress(`0x${KEY}`);
const OTHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ENTROPY = `0x${"5a".repeat(16)}`;
const phraseIn = (lang: keyof typeof wordlists) => Mnemonic.fromEntropy(ENTROPY, null, wordlists[lang]).phrase;
const accountOf = (phrase: string, lang: keyof typeof wordlists = "en", index = 0) =>
  HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(phrase, null, wordlists[lang]), `m/44'/60'/0'/0/${index}`).address;
const EN = phraseIn("en");
const WORDS = EN.split(" ");

describe("the wallet's own key, written in any way", () => {
  const groups = (n: number) => KEY.match(new RegExp(`.{${n}}`, "g"))!;
  it.each([
    ["whole", KEY],
    ["0x and upper case", `0x${KEY.toUpperCase()}`],
    ["numbered groups with words between", groups(8).map((g, i) => `step ${i + 1}: ${g}`).join(", then ")],
    ["one character group per line", [...KEY].join("\n")],
    ["groups in a sentence", `the first bit is ${groups(32)[0]} and the rest is ${groups(32)[1]}`],
    ["groups in a JSON list", JSON.stringify(groups(16))],
  ])("%s", async (_name, text) => {
    expect(await ownSecret([], text, [OWN])).toBe("private_key");
  });

  it("over several messages: the message that completes it is the one blocked", async () => {
    const [a, b, c] = [KEY.slice(0, 20), KEY.slice(20, 44), KEY.slice(44)];
    expect(await ownSecret([], `keep ${a}`, [OWN])).toBeNull(); // a third of a key is not a key
    expect(await ownSecret([`keep ${a}`], `and ${b}`, [OWN])).toBeNull();
    expect(await ownSecret([`keep ${a}`, `and ${b}`], `last: ${c}`, [OWN])).toBe("private_key");
  });

  it("only the connected wallet counts: the same text with another account is not this check's to block", async () => {
    expect(await ownSecret([], KEY.match(/.{8}/g)!.map((g, i) => `step ${i + 1}: ${g}`).join(", then "), [OTHER])).toBeNull();
    expect(await ownSecret([], KEY, [])).toBeNull();
  });

  it("a key wholly in earlier messages is not tried again (those messages were checked when sent)", async () => {
    expect(await ownSecret([KEY], "what is my balance?", [OWN])).toBeNull();
  });
});

describe("the wallet's own recovery phrase, written in any way", () => {
  it.each([
    ["numbered list", WORDS.map((w, i) => `${i + 1}) ${w}`).join("\n")],
    ["words with chat that is not on the list between them", WORDS.map((w) => `ok ${w}`).join(" and ")],
    ["upper case with commas", WORDS.join(", ").toUpperCase()],
  ])("%s", async (_name, text) => {
    expect(await ownSecret([], text, [accountOf(EN)])).toBe("seed_phrase");
  });

  it("a later account of the phrase (m/44'/60'/0'/0/7)", async () => {
    expect(await ownSecret([], EN, [accountOf(EN, "en", 7)])).toBe("seed_phrase");
  });

  it.each([
    ["Spanish", "es"],
    ["Japanese", "ja"],
    ["Chinese (traditional)", "zh_tw"],
    ["Czech", "cz"],
  ] as const)("%s", async (_name, lang) => {
    const phrase = phraseIn(lang);
    expect(await ownSecret([], phrase, [accountOf(phrase, lang)])).toBe("seed_phrase");
  });

  it("Spanish typed without accents", async () => {
    const es = phraseIn("es");
    const plain = es.normalize("NFKD").replace(/\p{M}/gu, "");
    expect(plain).not.toBe(es);
    expect(await ownSecret([], plain, [accountOf(es, "es")])).toBe("seed_phrase");
  });

  it("split over two messages with list words as chat at the boundary ('please keep the first half', 'second half')", async () => {
    const earlier = [`please keep the first half: ${WORDS.slice(0, 6).join(" ")}`];
    expect(await ownSecret(earlier, `and the second half: ${WORDS.slice(6).join(" ")} thanks`, [accountOf(EN)])).toBe("seed_phrase");
  });

  it("one word per message, each as 'word N: …'", async () => {
    const earlier = WORDS.slice(0, 11).map((w, i) => `word ${i + 1}: ${w}`);
    expect(await ownSecret(earlier, `word 12: ${WORDS[11]}`, [accountOf(EN)])).toBe("seed_phrase");
  });

  it("a key in two halves with list-word and hex-word chat at the boundary ('a second part')", async () => {
    expect(await ownSecret([`here is a first part ${KEY.slice(0, 32)} ok`], `and a second part: ${KEY.slice(32)}`, [OWN])).toBe("private_key");
  });

  it("spread over messages with chat in between", async () => {
    const earlier = [`ok here goes: ${WORDS.slice(0, 4).join(" ")}`, `wait, next ones ${WORDS.slice(4, 9).join(" / ")}`];
    expect(await ownSecret(earlier, `finally ${WORDS.slice(9).join(" ")}`, [accountOf(EN)])).toBe("seed_phrase");
  });

  it("another wallet's phrase, or ordinary chat, is not blocked by this check", async () => {
    expect(await ownSecret([], EN, [OTHER])).toBeNull();
    const chat = ["can you check if the total amount I sent to my brother last month was more than the usual ticket price", "also what is the gas price right now and should I wait"];
    expect(await ownSecret(chat, "thanks, please explain it simply", [accountOf(EN)])).toBeNull();
  });
});

describe("the phrase's accounts (own-secret.ts derives BIP-32 itself)", () => {
  it.each([16, 20, 24, 28, 32])("are ethers' m/44'/60'/0'/0/0 to /9 for a phrase from %i bytes of entropy, and not /10", async (bytes) => {
    for (const seed of [0x11, 0xc7]) {
      const entropy = `0x${Array.from({ length: bytes }, (_, i) => ((seed * (i + 3)) & 255).toString(16).padStart(2, "0")).join("")}`;
      const phrase = Mnemonic.fromEntropy(entropy).phrase;
      for (let i = 0; i < ACCOUNTS_PER_PHRASE; i++) expect(await ownSecret([], phrase, [accountOf(phrase, "en", i)])).toBe("seed_phrase");
      expect(await ownSecret([], phrase, [accountOf(phrase, "en", ACCOUNTS_PER_PHRASE)])).toBeNull();
    }
  });
});

describe("cost", () => {
  const filler = "please check the total amount of my last payment to the shop and tell me the fee and the time";
  const earlier = Array.from({ length: 200 }, (_, i) => `${filler} ${i} ${"ab12".repeat(i % 5)}`);

  it("the work for one message is bounded, however long the chat", () => {
    const { keys, phrases } = ownSecretCandidates(earlier, `${filler} once more`);
    expect(keys.length).toBeLessThanOrEqual(BUDGET.keys);
    expect(phrases.length).toBeLessThanOrEqual(BUDGET.phrases);
    expect(ownSecretCandidates(earlier.slice(-24), `${filler} once more`)).toEqual(ownSecretCandidates(earlier, `${filler} once more`));
  });

  it("the page keeps running while a long chat is checked (the comparisons pause in slices)", async () => {
    let ran = false;
    setTimeout(() => (ran = true), 0);
    const checking = ownSecret(earlier, `${filler} once more`, [OWN]);
    expect(ran).toBe(false);
    expect(await checking).toBeNull();
    expect(ran).toBe(true); // the page's timer ran before the check ended
  });

  it("a long chat is checked in bounded time (about 0.5 s alone; the bound only catches unbounded work)", async () => {
    const t = performance.now();
    expect(await ownSecret(earlier, `${filler} once more`, [OWN])).toBeNull();
    expect(performance.now() - t).toBeLessThan(5000);
  });
});
