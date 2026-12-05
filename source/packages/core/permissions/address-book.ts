import { getAddress } from "ethers";
import type { Address } from "../wallet/types.js";

/**
 * User-configured address book. This is the only trusted way to turn a name into an address:
 * exact (case-insensitive, trimmed) match, no lookup in transaction history, documents or model
 * output. Close names (`suggest`) are only offered to the user to pick; they never resolve.
 */
export interface AddressBookEntry {
  readonly name: string;
  readonly address: string;
}

export type RecipientResolution =
  | { readonly status: "resolved"; readonly address: Address; readonly source: "address_book" | "literal_address"; readonly name?: string }
  | { readonly status: "unknown_name"; readonly name: string }
  | { readonly status: "ambiguous_name"; readonly name: string }
  | { readonly status: "invalid_address"; readonly value: string };

export class AddressBook {
  #entries: ReadonlyMap<string, readonly Address[]> = new Map();
  #list: readonly { readonly name: string; readonly address: Address }[] = [];

  constructor(entries: readonly AddressBookEntry[]) {
    this.replace(entries);
  }

  /**
   * Swap in a new contact list (the user edited their contacts in the trusted page). Everything that
   * holds this instance sees the change at once. All entries are checked first: an invalid one throws
   * and leaves the old list in place. Never reachable from the agent port or the tool registry.
   */
  replace(entries: readonly AddressBookEntry[]): void {
    const map = new Map<string, Address[]>();
    const list: { name: string; address: Address }[] = [];
    for (const entry of entries) {
      const key = normalizeName(entry.name);
      if (!key) throw new Error("An address book entry has an empty name. Give every contact a name in the address book settings.");
      const address = getAddress(entry.address) as Address; // throws on invalid configuration
      map.set(key, [...(map.get(key) ?? []), address]);
      list.push(Object.freeze({ name: entry.name.trim(), address }));
    }
    this.#entries = map;
    this.#list = Object.freeze(list);
  }

  /**
   * Contacts whose address starts and ends like `address` but is a different address: the shape
   * of an address-poisoning attack. Empty when `address` is itself a contact.
   */
  lookalikes(address: string): readonly { readonly name: string; readonly address: Address }[] {
    if (this.contains(address)) return [];
    return this.#list.filter((e) => looksLike(e.address, address));
  }

  /** All contacts with checksummed addresses, in configuration order. */
  entries(): readonly { readonly name: string; readonly address: Address }[] {
    return this.#list;
  }

  /**
   * Contacts whose saved name the user wrote in ``text`` as whole words (case-insensitive, any
   * spacing, "Rahul's" counts). Only for the user's own message: never for documents or model output.
   */
  mentionedIn(text: string): readonly { readonly name: string; readonly address: Address }[] {
    return this.#list.filter((e) => namePattern(e.name).test(text));
  }

  names(): string[] {
    return [...this.#entries.keys()];
  }

  contains(address: string): boolean {
    const lower = address.toLowerCase();
    return [...this.#entries.values()].some((list) => list.some((a) => a.toLowerCase() === lower));
  }

  /** Resolve a literal 0x address or an exact address-book name. */
  resolve(value: string): RecipientResolution {
    const trimmed = value.trim();
    if (/^0x/i.test(trimmed)) {
      const address = checksumOrNull(trimmed);
      return address ? { status: "resolved", address, source: "literal_address" } : { status: "invalid_address", value: trimmed.slice(0, 64) };
    }
    const key = normalizeName(trimmed);
    const matches = this.#entries.get(key);
    if (!matches || matches.length === 0) return { status: "unknown_name", name: trimmed.slice(0, 64) };
    if (matches.length > 1) return { status: "ambiguous_name", name: trimmed.slice(0, 64) };
    const address = matches[0] as Address;
    const saved = this.#list.find((e) => e.address === address && normalizeName(e.name) === key)?.name ?? trimmed;
    return { status: "resolved", address, source: "address_book", name: saved };
  }

  /**
   * Saved names close to `query`, closest first, for a "did you mean" question. Never a resolution: the
   * user must pick one. Every word of the query must match its own word of the name, numbers exactly and
   * other words within a few typos; words of the name the query leaves out are allowed but rank lower.
   */
  suggest(query: string, max = 3): string[] {
    const q = words(query);
    if (q.length === 0) return [];
    const found: { name: string; score: number }[] = [];
    for (const { name } of this.#list) {
      if (found.some((f) => normalizeName(f.name) === normalizeName(name))) continue;
      const score = closeness(q, words(name));
      if (score !== null) found.push({ name, score });
    }
    return found.sort((a, b) => a.score - b.score).slice(0, max).map((f) => f.name);
  }
}

/** Lower-case words, accents and possessives dropped, letters split from digits ("Acount6" → acount, 6). */
function words(text: string): string[] {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['’]s\b/g, "").match(/\p{L}+|\p{N}+/gu) ?? [];
}

/** Typos allowed in a word of this length: Elasticsearch's fuzziness AUTO (none, then 1, then 2). */
function allowedEdits(length: number): number {
  return length <= 2 ? 0 : length <= 5 ? 1 : 2;
}

/** Edits between two query and name words, or Infinity when too far. Numbers are identifiers: exact only. */
function wordDistance(query: string, name: string): number {
  if (/\p{N}/u.test(query) || /\p{N}/u.test(name)) return query === name ? 0 : Infinity;
  const d = editDistance(query, name);
  return d <= allowedEdits(query.length) ? d : Infinity;
}

/** How far a query is from a saved name (lower is closer), or null when it is not close. */
function closeness(query: readonly string[], name: readonly string[]): number | null {
  const free = [...name];
  let edits = 0;
  for (const word of query) {
    const distances = free.map((n) => wordDistance(word, n));
    const best = Math.min(...distances);
    if (best === Infinity) return joinedCloseness(query, name);
    free.splice(distances.indexOf(best), 1);
    edits += best;
  }
  return edits + free.length / 2;
}

/** Words run together or split apart ("rahulsharma", "mc donald"): compared without spaces, same numbers. */
function joinedCloseness(query: readonly string[], name: readonly string[]): number | null {
  const numbers = (ws: readonly string[]) => ws.filter((w) => /\p{N}/u.test(w)).join(" ");
  if (numbers(query) !== numbers(name)) return null;
  const [q, n] = [query.join(""), name.join("")];
  const d = editDistance(q, n);
  return d <= allowedEdits(q.length) ? d + 0.5 : null;
}

/** Edit distance in which two swapped neighbouring letters count as one edit (optimal string alignment). */
function editDistance(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const d = Array.from({ length: x.length + 1 }, (_, i) => Array.from({ length: y.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      const row = d[i]!;
      const up = d[i - 1]!;
      row[j] = Math.min(up[j]! + 1, row[j - 1]! + 1, up[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) row[j] = Math.min(row[j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[x.length]![y.length]!;
}

/**
 * Address-poisoning heuristic: attackers generate addresses whose first and last characters match
 * an address the user knows, because wallets often shorten addresses to `0x1234…abcd`.
 * Compares 4 hex characters at each end (about 1 in 4 billion chance of a random match).
 */
export function looksLike(a: string, b: string, chars = 4): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x !== y && x.slice(2, 2 + chars) === y.slice(2, 2 + chars) && x.slice(-chars) === y.slice(-chars);
}

/** Whole-word, case-insensitive match of a saved name; spaces inside it match any whitespace. */
function namePattern(name: string): RegExp {
  const words = normalizeName(name).split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(String.raw`(?<![\p{L}\p{N}_])` + words.join(String.raw`\s+`) + String.raw`(?![\p{L}\p{N}_])`, "iu");
}

export function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Accepts all-lowercase/all-uppercase hex or a correct EIP-55 checksum.
 * Mixed-case input with a wrong checksum is rejected (likely a typo or tampering).
 */
export function checksumOrNull(value: string): Address | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
  try {
    return getAddress(value) as Address;
  } catch {
    return null;
  }
}
