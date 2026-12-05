import { computeAddress, computeHmac, Mnemonic, SigningKey, toUtf8Bytes, type Wordlist } from "ethers";
import { BIP39_WORDLISTS } from "./bip39-lists.js";
import { cleanForDetection, type SecretKind } from "./secrets.js";
import { bip39Lists, checksumOk, hexGroups, indexIn, PHRASE_LENGTHS, tokens, WORD } from "./secret-tokens.js";

/**
 * Layer 1 of the secret checker (AU-002, AU-009): the connected wallet's own key or recovery phrase, however it is
 * laid out. The hex groups and BIP-39 words of the chat's user messages are read in order, with everything else
 * ignored. Each candidate is turned into an address and compared with the wallet's accounts, so a match is a
 * cryptographic fact, never a guess from the text's shape, and reading the text this loosely blocks nothing else.
 *
 * Items: hex groups (read twice, all of them and without the ones made only of decimal digits, so the numbering of a
 * list or a date between groups does not count), or the words of one BIP-39 list (any of the ten). Digits,
 * punctuation and words that are not items are not read at all.
 *
 * Candidates (a key: items adding up to exactly 64 hex digits; a phrase: 12, 15, 18, 21 or 24 words of one list that
 * pass the checksum, compared on m/44'/60'/0'/0/i for the first ACCOUNTS_PER_PHRASE accounts):
 * 1. consecutive items of the chat's user messages, read as one stream: a key or phrase split over any number of
 *    messages, one item per message included, as long as no other item sits between its parts;
 * 2. up to MAX_BLOCKS messages, each giving one run of consecutive items, with up to CHAT list items of chat
 *    skipped in all between the runs ("please keep the first half: <words>", "and the second half: <words>"); a
 *    message of chat only, with no more items than that, is skipped whole;
 * 3. readings 1 and 2 again without a label the messages repeat ("word 1: fog", "word 2: spot", … one word per
 *    message), for phrases.
 * Not read: a key or phrase split over more than MAX_BLOCKS messages with chat that holds items between every part.
 * Only candidates that use the latest message are tried: the earlier ones were tried when those messages were sent.
 * The work per message is bounded (BUDGET): the candidates are picked first (cheap), then compared with the wallet in
 * slices of SLICE_MS, so the page stays responsive while a long chat is checked.
 */

/** How many accounts of a phrase are compared: MetaMask's first accounts are m/44'/60'/0'/0/0, /1, … */
export const ACCOUNTS_PER_PHRASE = 10;
/** Earlier user messages read with the latest. */
export const LOOKBACK = 24;
/** Reading 2: how many messages' runs make one candidate, and how many items of chat between them it may skip in all. */
export const MAX_BLOCKS = 3;
export const CHAT = 8;
/** A list word in this many messages or more (and in half of them) is read as a label, in a second view. */
export const LABEL_MESSAGES = 3;
/** The most work one message gets: candidates looked at, keys compared (~0.5 ms each), phrases compared (~11 ms each). */
export const BUDGET = { steps: 20_000, keys: 1_000, phrases: 40 } as const;
/** The comparisons run in slices of about this long, with the page let run between them. */
export const SLICE_MS = 20;

/**
 * The kind of the wallet secret in `latest` (with the chat's `earlier` user messages before it), or null. `accounts`:
 * the connected wallet's addresses.
 */
export async function ownSecret(earlier: readonly string[], latest: string, accounts: readonly string[]): Promise<SecretKind | null> {
  const mine = new Set(accounts.map((a) => a.toLowerCase()));
  if (!mine.size) return null;
  const { keys, phrases } = ownSecretCandidates(earlier, latest);
  const pace = slices();
  for (const key of keys) {
    if (mine.has(addressOfKey(key))) return "private_key";
    await pace();
  }
  for (const phrase of phrases) {
    if (accountsOfPhrase(phrase).some((a) => mine.has(a))) return "seed_phrase";
    await pace();
  }
  return null;
}

/** A phrase to compare: word indices into one BIP-39 list. */
export interface PhraseCandidate {
  readonly list: Wordlist;
  readonly indices: readonly number[];
}

/**
 * The candidates `ownSecret` compares with the wallet, in order: 64-hex keys (lower case) and phrases that pass the
 * checksum, each at most as many as BUDGET allows and without repeats.
 */
export function ownSecretCandidates(earlier: readonly string[], latest: string): { keys: string[]; phrases: PhraseCandidate[] } {
  const texts = [...earlier.slice(-LOOKBACK), latest].map(cleanForDetection);
  return { keys: keyCandidates(texts), phrases: phraseCandidates(texts) };
}

/** Resolves at once until about SLICE_MS of work has run since the last pause; then the page runs first. */
function slices(): () => Promise<void> {
  let since = Date.now();
  return async () => {
    if (Date.now() - since < SLICE_MS) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    since = Date.now();
  };
}

interface Budget {
  steps: number;
  derivations: number;
}

const spent = (b: Budget) => b.steps < 0 || b.derivations < 0;

/**
 * Calls `visit` with each candidate (readings 1 and 2 above) whose item sizes add up to one of `targets`, until it
 * returns true (found) or the budget runs out. `messages`: each message's items, the latest last.
 */
function search<T>(messages: readonly (readonly T[])[], size: (item: T) => number, targets: readonly number[], visit: (items: readonly T[]) => boolean, budget: Budget): boolean {
  const max = Math.max(...targets);
  const last = messages.length - 1;
  const lastItems = messages[last] ?? [];
  if (!lastItems.length) return false;

  // Reading 1: one stream; a candidate must end in the latest message.
  const stream = messages.flat();
  const firstLatest = stream.length - lastItems.length;
  let from = firstLatest;
  for (let reach = 0; from > 0 && reach + size(stream[from - 1] as T) < max; from--) reach += size(stream[from - 1] as T);
  for (let start = from; start < stream.length; start++) {
    let sum = 0;
    for (let end = start; end < stream.length; end++) {
      sum += size(stream[end] as T);
      if (sum > max) break;
      if (end < firstLatest || !targets.includes(sum)) continue;
      if (--budget.steps < 0) return false;
      if (visit(stream.slice(start, end + 1))) return true;
      if (spent(budget)) return false;
    }
  }

  // Reading 2: runs of up to MAX_BLOCKS messages, with chat between them; less chat first.
  const sums = messages.map((items) => {
    const out = [0];
    for (const item of items) out.push((out.at(-1) as number) + size(item));
    return out;
  });
  const runSize = (k: number, start: number, end: number) => (sums[k] as number[])[end + 1]! - (sums[k] as number[])[start]!;
  // `after`: the runs already taken (from later messages); `chat`: items skipped between runs so far.
  const extend = (k: number, after: readonly T[], total: number, chat: number, blocks: number, allowed: number): boolean => {
    if (k < 0 || blocks >= MAX_BLOCKS) return false;
    const items = messages[k] as readonly T[];
    for (let trail = 0; trail <= Math.min(items.length - 1, allowed - chat); trail++) {
      const end = items.length - 1 - trail;
      for (let start = end; start >= 0; start--) {
        const sum = total + runSize(k, start, end);
        if (sum > max) break;
        // The candidate starts here (what comes before the run is free; with no chat skipped, reading 1 tried it),
        // or goes on further back.
        const ends = targets.includes(sum) && chat + trail > 0;
        const goesOn = sum < max && chat + trail + start <= allowed;
        if (!ends && !goesOn) continue;
        if (--budget.steps < 0) return false;
        const joined = [...items.slice(start, end + 1), ...after];
        if (ends && visit(joined)) return true;
        if (goesOn && extend(k - 1, joined, sum, chat + trail + start, blocks + 1, allowed)) return true;
        if (spent(budget)) return false;
      }
    }
    // Message k is chat only.
    return items.length > 0 && chat + items.length <= allowed && extend(k - 1, after, total, chat + items.length, blocks, allowed);
  };
  for (let allowed = 1; allowed <= CHAT; allowed *= 2) {
    for (let end = lastItems.length - 1; end >= 0; end--) {
      for (let start = Math.min(end, allowed); start >= 0; start--) {
        const sum = runSize(last, start, end);
        if (sum >= max) continue;
        if (extend(last - 1, lastItems.slice(start, end + 1), sum, start, 1, allowed)) return true;
        if (spent(budget)) return false;
      }
    }
  }
  return false;
}

function keyCandidates(texts: readonly string[]): string[] {
  const all = texts.map((t) => hexGroups(t).flatMap((g) => (g ? [g.text.toLowerCase()] : [])));
  const found = new Set<string>();
  const budget: Budget = { steps: BUDGET.steps, derivations: BUDGET.keys };
  const visit = (groups: readonly string[]) => {
    const key = groups.join("");
    if (!found.has(key) && --budget.derivations >= 0) found.add(key);
    return false;
  };
  const views = [all, all.map((m) => m.filter((g) => !/^[0-9]+$/.test(g)))];
  for (const groups of views) if (!spent(budget)) search(groups, (g) => g.length, [64], visit, budget);
  return [...found];
}

function addressOfKey(hex: string): string {
  try {
    return computeAddress(`0x${hex}`).toLowerCase();
  } catch {
    return ""; // zero or not below the curve order: not a key
  }
}

function phraseCandidates(texts: readonly string[]): PhraseCandidate[] {
  const words = texts.map((t) => tokens(t, WORD).map((w) => w.text));
  const found = new Map<string, PhraseCandidate>();
  const budget: Budget = { steps: BUDGET.steps, derivations: BUDGET.phrases };
  bip39Lists().forEach((list, l) => {
    if (spent(budget)) return;
    const onList = words.map((m) => m.map((w) => indexIn(list, w)).filter((i) => i >= 0));
    const visit = (indices: readonly number[]) => {
      const id = `${l}:${indices.join(",")}`;
      if (checksumOk(indices) && !found.has(id) && --budget.derivations >= 0) found.set(id, { list: BIP39_WORDLISTS[l] as Wordlist, indices });
      return false;
    };
    const unlabelled = withoutLabels(onList);
    const views = unlabelled.some((m, i) => m.length !== onList[i]?.length) ? [onList, unlabelled] : [onList];
    for (const view of views) if (!spent(budget)) search(view, () => 1, PHRASE_LENGTHS, visit, budget);
  });
  return [...found.values()];
}

/**
 * The messages without a label they repeat: a list word in at least LABEL_MESSAGES messages and in half of those with
 * words at all ("word 1: fog", "word 2: spot", …). A phrase word repeated that often is read by the first view.
 */
function withoutLabels(messages: readonly (readonly number[])[]): (readonly number[])[] {
  const counts = new Map<number, number>();
  for (const m of messages) for (const i of new Set(m)) counts.set(i, (counts.get(i) ?? 0) + 1);
  const withWords = messages.filter((m) => m.length).length;
  const label = (i: number) => (counts.get(i) ?? 0) >= Math.max(LABEL_MESSAGES, withWords / 2);
  return messages.map((m) => m.filter((i) => !label(i)));
}

/** The secp256k1 group order. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const hex32 = (k: bigint) => `0x${k.toString(16).padStart(64, "0")}`;
const hardened = (i: number) => (i | 0x80000000) >>> 0;

interface Node {
  readonly key: bigint;
  readonly chain: string;
}

/** BIP-32 private child derivation; null for the indices BIP-32 says to skip (about one in 2^127). */
function child(parent: Node, index: number): Node | null {
  const at = index.toString(16).padStart(8, "0");
  const data = index >= 0x80000000 ? `0x00${hex32(parent.key).slice(2)}${at}` : `${SigningKey.computePublicKey(hex32(parent.key), true)}${at}`;
  const out = computeHmac("sha512", parent.chain, data);
  const tweak = BigInt(out.slice(0, 66));
  const key = (tweak + parent.key) % N;
  return tweak >= N || key === 0n ? null : { key, chain: `0x${out.slice(66)}` };
}

/**
 * The phrase's first ACCOUNTS_PER_PHRASE addresses (m/44'/60'/0'/0/i), lower case: BIP-32 derived directly, with one
 * curve multiplication per address and one for each of the two non-hardened parents (compared with ethers'
 * HDNodeWallet in tests/core/privacy/own-secret.test.ts).
 */
function accountsOfPhrase({ list, indices }: PhraseCandidate): string[] {
  try {
    const seed = Mnemonic.fromPhrase(list.join(indices.map((i) => list.getWord(i))), null, list).computeSeed();
    const master = computeHmac("sha512", toUtf8Bytes("Bitcoin seed"), seed);
    let node: Node | null = { key: BigInt(master.slice(0, 66)), chain: `0x${master.slice(66)}` };
    for (const index of [hardened(44), hardened(60), hardened(0), 0]) if (node) node = child(node, index);
    if (!node) return [];
    const out: string[] = [];
    for (let i = 0; i < ACCOUNTS_PER_PHRASE; i++) {
      const account = child(node, i);
      if (account) out.push(computeAddress(hex32(account.key)).toLowerCase());
    }
    return out;
  } catch {
    return []; // not a phrase ethers accepts
  }
}
