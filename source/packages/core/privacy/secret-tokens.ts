import { sha256 } from "ethers";
import rules from "../../contracts/detection/detection-rules.json" with { type: "json" };
import { BIP39_WORDLISTS } from "./bip39-lists.js";

/**
 * Secret detection by content, not by layout (AU-002). There is no list of separators: formatting is ignored.
 *
 * - A seed phrase is 12, 15, 18, 21 or 24 consecutive *words* from one BIP-39 list (any of the ten languages) that
 *   pass the phrase's checksum. A word is a run of letters; digits, punctuation, spaces and symbols between words are
 *   not words, so a numbered list, commas, slashes or one word per line read the same as spaces. A word that is not
 *   on the list ends the run: everyday prose is full of such words ("the", "my", "is", "to"), and the checksum turns
 *   away 15 in 16 random runs of 12 list words.
 * - A private key is 64 hex digits in a row of hex groups, whatever non-alphanumeric characters sit between them: one
 *   group of exactly 64, or consecutive groups adding up to exactly 64 with both a digit and a letter a-f. A group is
 *   a run of letters and digits that is all hex ("0x" in front starts a new value, so it is never joined to the group
 *   before it); any other run of letters and digits ends the row. Two kinds of 64-hex value are not keys (#524): one
 *   that cannot be a secp256k1 key (0, or n and above, such as 0xfff…f, a root delegation's authority and the max
 *   approval), and one value of 64 written as a transaction reference ("/tx/0x…" in an explorer link, "tx hash 0x…")
 *   in a text with no word such as "key", "private" or "seed" (detection-rules.json txReference).
 *
 * The chat server applies the same rules (llm_guardrails/secret_detection.py). Both test suites run the shared cases
 * in packages/contracts/detection/secret-cases.json.
 */

export interface Span {
  readonly start: number;
  readonly end: number;
}

export const PHRASE_LENGTHS = [12, 15, 18, 21, 24] as const;

/** A word as compared with the lists: NFKC, lower case. */
export const wordKey = (w: string): string => w.normalize("NFKC").toLowerCase();
/**
 * A Latin word without its accents ("abaco" for "ábaco"), as people often type Spanish, French, Italian, Portuguese or
 * Czech words; null for a word in another script, which is only ever compared exactly.
 */
export function foldedKey(w: string): string | null {
  const f = w.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return /^[a-z]+$/.test(f) ? f : null;
}

export interface ListIndex {
  readonly exact: ReadonlyMap<string, number>;
  /** -1: two words of the list fold to the same text, so the folded form names neither. */
  readonly folded: ReadonlyMap<string, number>;
}

let LISTS: readonly ListIndex[] | null = null;

/** The ten BIP-39 lists, indexed once on first use. */
export function bip39Lists(): readonly ListIndex[] {
  if (LISTS) return LISTS;
  LISTS = BIP39_WORDLISTS.map((list) => {
    const exact = new Map<string, number>();
    const folded = new Map<string, number>();
    for (let i = 0; i < 2048; i++) {
      const word = list.getWord(i);
      exact.set(wordKey(word), i);
      const key = foldedKey(word);
      if (key !== null) folded.set(key, folded.has(key) && folded.get(key) !== i ? -1 : i);
    }
    return { exact, folded };
  });
  return LISTS;
}

/** The word's place in the list, or -1. */
export function indexIn(list: ListIndex, word: string): number {
  const i = list.exact.get(wordKey(word));
  if (i !== undefined) return i;
  const key = foldedKey(word);
  const j = key === null ? undefined : list.folded.get(key);
  return j === undefined ? -1 : j;
}

/** BIP-39's checksum on word indices: the last len/3 bits are the first bits of SHA-256 of the bits before them. */
export function checksumOk(indices: readonly number[]): boolean {
  const csBits = indices.length / 3;
  let acc = 0n;
  for (const i of indices) acc = (acc << 11n) | BigInt(i);
  const cs = Number(acc & ((1n << BigInt(csBits)) - 1n));
  const entropy = (acc >> BigInt(csBits)).toString(16).padStart((indices.length * 4) / 3 * 2, "0");
  const first = parseInt(sha256(`0x${entropy}`).slice(2, 4), 16);
  return first >> (8 - csBits) === cs;
}

export interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export function tokens(text: string, re: RegExp): Token[] {
  return [...text.matchAll(re)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

/** Words: runs of letters. */
export const WORD = /\p{L}+/gu;
/** Runs of ASCII letters and digits (the text is NFKC-normalised first, so full-width digits are ASCII). */
export const ALNUM = /[0-9A-Za-z]+/g;

/** Where 12 to 24 consecutive words of one list pass the checksum (the whole run of list words they sit in). */
export function phraseSpans(clean: string): Span[] {
  const words = tokens(clean, WORD);
  const found: Span[] = [];
  for (const list of bip39Lists()) {
    let run: { token: Token; index: number }[] = [];
    const close = () => {
      const first = run[0];
      const last = run.at(-1);
      if (first && last && run.length >= PHRASE_LENGTHS[0] && holdsPhrase(run.map((r) => r.index))) found.push({ start: first.token.start, end: last.token.end });
      run = [];
    };
    for (const token of words) {
      const index = indexIn(list, token.text);
      if (index >= 0) run.push({ token, index });
      else close();
    }
    close();
  }
  return found;
}

function holdsPhrase(indices: readonly number[]): boolean {
  return PHRASE_LENGTHS.some((length) => {
    for (let start = 0; start + length <= indices.length; start++) if (checksumOk(indices.slice(start, start + length))) return true;
    return false;
  });
}

const UUID = /(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])/g;
const HEX = /^[0-9a-f]+$/i;

/** A hex group: the token's text without a leading "0x", if what is left is all hex; start and end include the "0x". */
export interface HexGroup extends Token {
  /** "0x" in front: the group starts a value. */
  readonly prefixed: boolean;
}

/** The text's hex groups, in order, with null where a run of letters and digits that is not hex sits between two. */
export function hexGroups(text: string): (HexGroup | null)[] {
  const out: (HexGroup | null)[] = [];
  for (const t of tokens(text, ALNUM)) {
    const prefixed = /^0x/i.test(t.text) && t.text.length > 2;
    const body = prefixed ? t.text.slice(2) : t.text;
    out.push(HEX.test(body) ? { text: body, start: t.start, end: t.end, prefixed } : null);
  }
  return out;
}

/** secp256k1's group order: a private key is in [1, n - 1]. */
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const TX_BEFORE = new RegExp(`(?:${rules.txReference.before})$`);
const TX_WARNING = new RegExp(rules.txReference.warning);
const ONE_VALUE = /^(?:0x)?[0-9a-f]{64}$/i;

function canBeKey(digits: string): boolean {
  const value = BigInt(`0x${digits}`);
  return value > 0n && value < SECP256K1_N;
}

/** True if the value at `span` is one 64-hex value written as a transaction reference, in a text with no warning word. */
function txReference(clean: string, span: Span): boolean {
  if (!ONE_VALUE.test(clean.slice(span.start, span.end))) return false;
  const lower = clean.toLowerCase();
  return TX_BEFORE.test(lower.slice(0, span.start)) && !TX_WARNING.test(lower);
}

/** Where a private key is, as described at the top. UUIDs (ids in a list) never add up to one. */
export function keySpans(clean: string): Span[] {
  // A UUID becomes a run of a non-hex letter, as long as it was: it ends the row and positions stay valid.
  const groups = hexGroups(clean.replace(UUID, (id) => "z".repeat(id.length)));
  const found: Span[] = [];
  let row: HexGroup[] = [];
  const close = () => {
    for (let start = 0; start < row.length; start++) {
      let total = 0;
      for (let end = start; end < row.length; end++) {
        total += (row[end] as HexGroup).text.length;
        if (total > 64) break;
        if (total !== 64) continue;
        const joined = row.slice(start, end + 1).map((g) => g.text).join("");
        if (!canBeKey(joined)) continue;
        if (end === start || (/[0-9]/.test(joined) && /[a-f]/i.test(joined))) found.push({ start: (row[start] as HexGroup).start, end: (row[end] as HexGroup).end });
      }
    }
    row = [];
  };
  for (const g of groups) {
    if (!g || g.prefixed) close();
    if (g) row.push(g);
  }
  close();
  return found.filter((span) => !txReference(clean, span));
}
