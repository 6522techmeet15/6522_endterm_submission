import { isFiatWord } from "./currencies.js";
import { cleanForDetection } from "../../privacy/secrets.js";
import type { GroundContext } from "../layer.js";

/**
 * Vocabularies. What a word means is decided here, from the app's trusted config (contacts, ENS names
 * looked up in this chat, token labels, the network's own symbol) and a few short fixed lists. A word
 * that is in none of them never turns a number into ETH.
 */

export type Asset =
  | { readonly kind: "eth" }
  /** A label from the app's trusted token list, lower-case. */
  | { readonly kind: "token"; readonly label: string }
  /** The contract address of the token being checked, as the user typed it (lower-case). */
  | { readonly kind: "tokenAddress"; readonly address: string }
  /** Another currency or an unknown ticker: never ETH and never a listed token. */
  | { readonly kind: "other"; readonly word: string };

export const ETH: Asset = { kind: "eth" };

export interface Contact {
  readonly name: string;
  /** Lower-case. */
  readonly address: string;
  /** Whole-word, case-insensitive match of the name, with any whitespace between its words. */
  readonly pattern: RegExp;
}

export interface Lexicon {
  /** Longest name first, so "Rahul Sharma" is found before "Rahul". */
  readonly contacts: readonly Contact[];
  readonly tokenLabels: ReadonlySet<string>;
  readonly ethWords: ReadonlySet<string>;
  /** The contract of the token being checked: in the text it names the asset, never a recipient. */
  readonly tokenAddresses: ReadonlySet<string>;
  /** Everything above, as one string: two lexicons with the same key read any text the same way. */
  readonly key: string;
}

/** A unit next to a number. For ETH, `decimals` scales the number to wei (ETH 18, gwei 9, wei 0). */
export interface Unit {
  readonly asset: Asset;
  readonly decimals?: number;
}

const ETH_WORDS = ["eth", "ether", "ethers"];

/** Other currencies and generic token words. A number next to one of them is not ETH. */
const OTHER_CURRENCY_WORDS = new Set([
  "usd", "usdc", "usdt", "dai", "tusd", "weth", "wbtc", "btc", "bitcoin", "eur", "eurc", "gbp", "inr", "jpy",
  "dollar", "dollars", "buck", "bucks", "rupee", "rupees", "rs", "euro", "euros", "pound", "pounds", "yen",
  "token", "tokens", "coin", "coins", "sat", "sats", "cent", "cents",
]);

/** Words and symbols the reader gives for US dollars ("$" reads as "usd"). */
const USD_WORDS = new Set(["usd", "dollar", "dollars", "buck", "bucks"]);

/**
 * Words written between a number and a word for dollars that say the dollars are US dollars: "1.06 US dollars",
 * "5 U.S. dollars", "5 United States dollars", "5 American dollars". Lower case, without dots. Any other word there
 * ("Canadian dollars", "HK dollars") names another currency and is never read as US dollars (#551).
 */
export const US_QUALIFIERS: readonly (readonly string[])[] = [["us"], ["u", "s"], ["united", "states"], ["american"]];

/** The words for a qualifier and a currency, lower case and without dots: whether they say US dollars. */
export function isUsQualified(qualifier: readonly string[], currency: string): boolean {
  return isUsdWord(currency) && US_QUALIFIERS.some((q) => q.length === qualifier.length && q.every((w, i) => w === qualifier[i]));
}

export function isUsdWord(word: string): boolean {
  return USD_WORDS.has(word.toLowerCase());
}

/** Upper-case words that are not tickers. Any other short upper-case word after a number reads as one. */
const NOT_TICKERS = new Set(["I", "OK", "ASAP", "PLS", "PLZ", "FYI", "BTW", "AM", "PM", "NO", "YES", "TO", "FOR", "AND", "THE", "NOW", "ID", "IT"]);

const SYMBOL_UNITS: Readonly<Record<string, Unit>> = {
  "Ξ": { asset: ETH, decimals: 18 },
  "$": { asset: { kind: "other", word: "usd" } },
  "€": { asset: { kind: "other", word: "eur" } },
  "£": { asset: { kind: "other", word: "gbp" } },
  "₹": { asset: { kind: "other", word: "inr" } },
  "¥": { asset: { kind: "other", word: "jpy" } },
};

/**
 * `ensNames`: ENS names trusted code looked up in this chat, normalised name → lower-case address (#180).
 *
 * - An ENS name reads like a contact of that name with the address it points to, so "send 0.1 ETH to
 *   alice.eth" is a request to that address. Only the exact name: never inside a longer one
 *   ("pay.alice.eth", "alice.eth.example"). A contact saved under the same name wins.
 * - A contact's name is never read inside a dotted name: "alice.eth" does not name the contact Alice.
 */
/** `tokenAddresses`: more trusted token contracts a number or word may name (a swap's two sides), beside `ctx.token`. */
export function buildLexicon(
  ctx: Pick<GroundContext, "addressBook"> & Partial<GroundContext>,
  ensNames: ReadonlyMap<string, string> = new Map(),
  tokenAddresses: readonly string[] = [],
): Lexicon {
  const contacts: Contact[] = ctx.addressBook
    .entries()
    // A name with nothing left once cleaned like the text it is matched in (reader.ts) is skipped.
    .filter((c) => cleanForDetection(c.name).trim() !== "")
    .map((c) => ({ name: c.name, address: c.address.toLowerCase(), pattern: boundedPattern(c.name.trim().split(/\s+/).map(escapeRegExp).join("\\s+")) }));
  const taken = new Set(contacts.map((c) => c.name.trim().toLowerCase()));
  const ens: Contact[] = [...ensNames]
    .filter(([name]) => !taken.has(name))
    .map(([name, address]) => ({ name, address, pattern: boundedPattern(escapeRegExp(name)) }));
  const all = [...contacts, ...ens].sort((a, b) => b.name.length - a.name.length);
  const ethWords = new Set(ETH_WORDS);
  if (ctx.nativeSymbol) ethWords.add(ctx.nativeSymbol.toLowerCase());
  const tokenLabels = new Set((ctx.assetLabels ?? []).map((l) => l.toLowerCase()));
  const addresses = new Set([...(ctx.token ? [ctx.token.address] : []), ...tokenAddresses].map((a) => a.toLowerCase()));
  const key = JSON.stringify([
    all.map((c) => [c.name, c.address]),
    [...tokenLabels].sort(),
    [...ethWords].sort(),
    [...addresses].sort(),
  ]);
  return { contacts: all, tokenLabels, ethWords, tokenAddresses: addresses, key };
}

/** What a word written next to a number means, or null when it is not a unit at all ("to", "each"). */
export function unitOfWord(raw: string, lex: Lexicon): Unit | null {
  const word = raw.toLowerCase();
  if (lex.ethWords.has(word)) return { asset: ETH, decimals: 18 };
  if (word === "gwei") return { asset: ETH, decimals: 9 };
  if (word === "wei") return { asset: ETH, decimals: 0 };
  if (lex.tokenLabels.has(word)) return { asset: { kind: "token", label: word } };
  // Money other than US dollars: the full ISO 4217 list, names and signs (currencies.ts).
  if (OTHER_CURRENCY_WORDS.has(word) || isFiatWord(word)) return { asset: { kind: "other", word } };
  // An unknown ticker ("LINK", "PEPE", "stETH", "wBTC") is still a currency, so the number is not ETH.
  if (looksLikeTicker(raw)) return { asset: { kind: "other", word } };
  return null;
}

/**
 * A unit written before a number ("TUSD 0.5", "ETH 0.1"). Only words that are surely assets: before a
 * number, most words are not units ("send Rahul 0.1", "about 0.1").
 */
export function assetBeforeNumber(raw: string, lex: Lexicon): Unit | null {
  return unitOfWord(raw, lex);
}

function looksLikeTicker(raw: string): boolean {
  if (/^[A-Z][A-Z0-9]{1,7}$/.test(raw)) return !NOT_TICKERS.has(raw);
  // A lower-case prefix on an upper-case ticker: stETH, wBTC, cbETH, rETH.
  return /^[a-z]{1,4}[A-Z][A-Z0-9]{1,7}$/.test(raw);
}

export function unitOfSymbol(symbol: string): Unit | null {
  return Object.hasOwn(SYMBOL_UNITS, symbol) ? (SYMBOL_UNITS[symbol] ?? null) : null;
}

/** A word that names an asset even without a number ("half an ETH", "pay in TUSD"). */
export function assetOfWord(raw: string, lex: Lexicon): Asset | null {
  const word = raw.toLowerCase();
  if (lex.ethWords.has(word)) return ETH;
  if (lex.tokenLabels.has(word)) return { kind: "token", label: word };
  return null;
}

/** Whole words, case-insensitive, and never part of a dotted name (a dot then a letter or digit on either side). */
function boundedPattern(body: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_]|[\\p{L}\\p{N}_-]\\.)${body}(?![\\p{L}\\p{N}_]|\\.[\\p{L}\\p{N}_-])`, "giu");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
