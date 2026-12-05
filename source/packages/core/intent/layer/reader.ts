import { formatEther, getAddress } from "ethers";
import { cleanForDetection } from "../../privacy/secrets.js";
import { numberWordsAt } from "../number-words.js";
import { ETH, assetBeforeNumber, assetOfWord, isUsQualified, unitOfSymbol, unitOfWord, type Asset, type Lexicon, type Unit } from "./lexicon.js";

/**
 * The reader. Reads one piece of text once, left to right, into pieces with positions, then turns the
 * clauses that ask for a payment into transfer frames (recipient, amount). No model is involved. When
 * it cannot pair values exactly it says so (`ambiguous`) instead of guessing.
 *
 * - The text is read as the user sees it: look-alike letters ("Ѕend 0.01 ЕTH" in Cyrillic) as Latin,
 *   fullwidth forms as plain ones, invisible characters gone, as the privacy layer reads it.
 * - A number is never guessed. Commas in proper groups are thousands, in groups of three ("1,055",
 *   "12,500.5") or Indian lakh groups ("1,00,000"); a comma before one or two final digits is a decimal
 *   point ("0,5", "1,25"); any other comma ("0,055", "0,001", "1.055,5") makes the amount unclear. An
 *   unclear amount is never a value: its frame waits for the user to state it plainly, and the layer
 *   offers its possible readings as choices.
 * - A written amount ends at a space, never inside a word. Digits that go on after the number in the
 *   same word ("0?005ETH", "0ff0005", "0.5;1") make the whole word one unclear amount, never two
 *   numbers; one stray mark between two runs of digits ("0?005") offers its two readings (0.005 or 5),
 *   anything else none. A "0x" word that is not a valid address is a reference (a hash or hex).
 * - A clause asks for a payment only when the user is the one paying: not a question about a payment
 *   ("did Rahul send…"), not someone else paying ("Rahul will refund me"), not "send me".
 * - A sentence without such a clause continues the request before it only as a bare list.
 * - A word right after a number is a unit unless it is a small function word, so an asset ETHPS does not
 *   know ("0.5 link", "0.5 stETH") is never read as ETH; a known asset may come before the number.
 * - A decimal comma ("0,1"), an exponent glued to a unit ("1e17wei") and scale words ("0.5 thousand")
 *   are read exactly or not at all.
 * - "not" alone does not cancel; "don't" cancels only when it refers to doing something.
 */

/** Longest text read in full. A longer message is never vouched for. */
export const MAX_READ_CHARS = 100_000;

export interface AmountValue {
  readonly asset: Asset;
  /** Canonical decimal in the asset's own unit: ETH, a token, or a currency. */
  readonly decimal: string;
  /** For ETH: the exact amount in wei. */
  readonly wei?: bigint;
  /** No unit was written next to it. */
  readonly bare: boolean;
}

export interface RecipientValue {
  /** Lower-case. */
  readonly address: string;
  /** The contact's name, when the user named a contact rather than typing an address. */
  readonly contact?: string;
  /** False for a mixed-case address whose EIP-55 checksum fails: most likely a typo. */
  readonly valid: boolean;
}

/** An amount written in a form with more than one reading ("0,055"). Never a value; only choices. */
export interface UnclearAmount {
  /** Exactly what the user wrote, e.g. "0,055". */
  readonly raw: string;
  /** Its possible readings, most likely first. Empty when no reading is a plain number ("1.2.3"). */
  readonly options: readonly AmountValue[];
}

export interface FrameDraft {
  readonly recipient?: RecipientValue;
  readonly amount?: AmountValue;
  /** Set instead of `amount` when the user wrote the amount unclearly. */
  readonly unclearAmount?: UnclearAmount;
  /** The words the frame was read from. */
  readonly quote: string;
}

/** Words that change what a message means. Code does not follow them; the model's reading needs a check. */
export type Signal = "cancel" | "transform" | "reference" | "condition" | "correction";

export interface MessageReading {
  /** At least one clause asks the assistant to pay someone. */
  readonly hasRequest: boolean;
  /** A clause asks about something ("did it go through?", "can you check…") rather than asking to pay. */
  readonly question: boolean;
  readonly signals: ReadonlySet<Signal>;
  /** The sentence that holds the first signal, for the card. */
  readonly signalQuote?: string;
  /** A request that cannot be split into clear transfers, or an unreadable number ("1.5k") in it. */
  readonly ambiguous: boolean;
  readonly frames: readonly FrameDraft[];
  /** Every recipient in the text: contacts named and addresses typed (the token's own contract excluded). */
  readonly recipients: readonly RecipientValue[];
  /** Every amount in the text that is not a reference ("#7", "invoice 42", a date). Bare ones count as ETH. */
  readonly amounts: readonly AmountValue[];
  /** Assets the text names, with or without a number. */
  readonly assetsNamed: readonly Asset[];
  /** Every amount in the text written in a form with more than one reading. Never in `amounts`. */
  readonly unclear: readonly UnclearAmount[];
}

/**
 * Verbs that ask for a payment, the everyday ones included ("shoot 0.1 ETH to Rahul", "venmo Rahul 5 USDC"):
 * a request in other words is not one at all, and its typed values would read as not chosen by the user.
 * The server's proposal check (packages/agent/llm_guardrails/tool_calls.py `_PAY`) lists the same words.
 */
const VERBS = new Set([
  "send", "pay", "transfer", "give", "tip", "wire", "move", "refund", "repay", "return", "forward", "reimburse", "split",
  "shoot", "hand", "chuck", "push", "lend", "pass", "zap", "venmo", "fund", "deposit", "remit", "dispatch", "gift",
  "contribute", "bung", "settle", "donate",
]);
/** A clause starting with one of these asks about something, never for something. */
const STATUS_AUX = new Set(["did", "does", "do", "has", "have", "had", "is", "are", "was", "were", "am", "isn't", "didn't", "hasn't", "wasn't"]);
/** "can you send…" asks for a payment; "can Rahul get…", "can you check…" do not. */
const POLITE_AUX = new Set(["can", "could", "will", "would", "may", "might", "shall"]);
const WH_WORDS = new Set(["what", "where", "why", "how", "which", "who", "whom", "whose"]);
const YOU = new Set(["you", "u", "ya"]);
/** Someone other than the user doing the paying, when written before the verb. */
const THIRD_PERSON = new Set(["he", "she", "they", "someone", "somebody", "everyone", "nobody"]);
/** Before the verb these make the user (or "you", the assistant) the one acting, whoever else is named. */
const ACTOR_WORDS = new Set(["you", "u", "please", "pls", "plz", "kindly", "so", "i", "i'll", "i'd", "we", "let's", "lets"]);
const SELF = new Set(["me", "us", "myself", "ourselves"]);

const SIGNAL_WORDS: Readonly<Record<string, Signal>> = {
  cancel: "cancel", nevermind: "cancel", stop: "cancel", scrap: "cancel", undo: "cancel", nope: "cancel",
  swap: "transform", switch: "transform", reverse: "transform", flip: "transform", double: "transform",
  triple: "transform", twice: "transform", half: "transform", halve: "transform", split: "transform",
  divide: "transform", share: "transform", rest: "transform", remaining: "transform", remainder: "transform",
  plus: "transform", minus: "transform", extra: "transform", percent: "transform", add: "transform",
  subtract: "transform", except: "transform", more: "transform", less: "transform",
  same: "reference", again: "reference", previous: "reference", earlier: "reference", last: "reference",
  above: "reference", usual: "reference", another: "reference",
  if: "condition", unless: "condition", when: "condition", after: "condition", before: "condition",
  once: "condition", until: "condition",
  actually: "correction", instead: "correction", rather: "correction", sorry: "correction",
  correction: "correction", wait: "correction", meant: "correction", oops: "correction",
};

const SIGNAL_PAIRS: readonly (readonly [string, string, Signal])[] = [
  ["never", "mind", "cancel"],
  ["forget", "it", "cancel"],
  ["forget", "that", "cancel"],
  ["forget", "about", "cancel"],
  ["one", "more", "reference"],
  ["make", "it", "correction"],
  ["change", "it", "correction"],
  ["change", "to", "correction"],
];

/** "don't" cancels when it is about doing something ("don't send it", "don't.") and not otherwise ("I don't know"). */
const NEGATIONS = new Set(["don't", "dont", "won't", "wont", "shouldn't", "not"]);
const NEGATED_ACTS = new Set([...VERBS, "do", "it", "that", "this", "bother", "go", "proceed", "need", "want", "anything"]);

const EACH = new Set(["each", "apiece"]);
const CLAUSE_WORDS = new Set(["and", "then", "also", "but"]);
/** A number right after one of these is a reference, not an amount: "invoice 42", "order no 7", "day 3". */
const REF_MARKERS = new Set([
  "invoice", "order", "no", "number", "id", "ticket", "room", "page", "item", "ref", "reference", "code",
  "account", "table", "seat", "flight", "bill", "day", "version", "step", "chapter", "line", "case",
  "receipt", "booking", "appointment", "apartment", "apt", "unit", "floor", "gate", "platform", "row", "year",
]);
/** "0.5 thousand", "2 million": a scale the reader will not guess. */
const SCALE_WORDS = new Set(["thousand", "thousands", "million", "millions", "billion", "billions", "k", "m", "bn", "lakh", "lakhs", "crore", "crores", "grand"]);
/** A sentence with no verb continues the request before it only when it holds nothing else than these. */
const LIST_WORDS = new Set(["to", "and", "for", "each", "also", "then", "please", "the", "a", "an"]);
/** "0.5 of my LINK": words skipped to find the unit after "of". */
const OF_SKIP = new Set(["the", "my", "your", "our", "his", "her", "their", "that", "this", "these", "those"]);
/**
 * Words that can follow an amount without being its unit. Any other word right after a number is read
 * as the asset ("0.5 link", "2 stETH"), which is never ETH unless it is an ETH word.
 */
const FUNCTION_WORDS = new Set([
  "to", "for", "each", "and", "or", "nor", "of", "at", "in", "on", "by", "from", "with", "without", "into", "onto",
  "via", "over", "under", "between", "among", "amongst", "per", "worth", "apiece", "about", "around", "approx",
  "approximately", "roughly", "exactly", "just", "only", "total", "altogether", "overall", "max", "maximum", "min",
  "minimum", "please", "pls", "plz", "kindly", "now", "then", "today", "tonight", "tomorrow", "tmrw", "tmr",
  "yesterday", "later", "soon", "asap", "rn", "immediately", "right", "again", "the", "a", "an", "more", "less",
  "extra", "back", "so", "since", "because", "cause", "cuz", "as", "but", "if", "when", "after", "before",
  "instead", "too", "also", "thanks", "thank", "thx", "ty", "ok", "okay", "which", "that", "this", "these",
  "those", "it", "its", "is", "was", "will", "would", "should", "can", "could", "me", "him", "her", "them", "us",
  "you", "u", "my", "his", "their", "our", "your", "here", "there", "bro", "mate", "dude", "man", "sir", "buddy",
  "lol", "haha", "hey", "hi", "yes", "yeah", "yep", "no", "not", "ever", "still", "already", "even", "both",
  "all", "every", "sent", "paid", "done", "times", "x", "morning", "evening", "afternoon", "night", "week",
  "month", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "daily", "weekly",
  "monthly", "i", "i'll", "i'd", "we", "he", "she", "they", "are", "am", "be", "been", "got", "get",
]);

type Tok =
  | { readonly t: "addr"; readonly s: number; readonly e: number; readonly value: string; readonly valid: boolean }
  | { readonly t: "num"; readonly s: number; readonly e: number; readonly decimal: string | null; readonly unclear?: { readonly raw: string; readonly options: readonly string[] } }
  | { readonly t: "ref"; readonly s: number; readonly e: number }
  | { readonly t: "word"; readonly s: number; readonly e: number; readonly raw: string; readonly w: string }
  | { readonly t: "sym"; readonly s: number; readonly e: number; readonly ch: string }
  | { readonly t: "sep"; readonly s: number; readonly e: number; readonly ch: string };
type Word = Extract<Tok, { t: "word" }>;

const ADDRESS = /0[xX][0-9a-fA-F]{40}(?![0-9a-zA-Z])/y;
const DATE_TIME = /(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{1,2}:\d{2}(?::\d{2})?)(?![\d.])/y;
/** Digits with any commas and dots between them. `readNumber` decides what they mean. */
const NUMBER = /\d(?:[\d,.]*\d)?|\.\d+/y;
const PLAIN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
/** Thousands in groups of three ("1,055", "12,500.5") or Indian lakh groups ("1,00,000", "12,34,567"). */
const GROUPED = /^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$|^[1-9]\d?(?:,\d{2})*,\d{3}(?:\.\d+)?$/;
/** A decimal comma: one or two digits after it, at the end ("0,5", "1,25"). */
const DECIMAL_COMMA = /^\d+,\d{1,2}$/;

type NumberReading =
  | { readonly kind: "value"; readonly decimal: string | null }
  | { readonly kind: "unclear"; readonly raw: string; readonly options: readonly string[] }
  | { readonly kind: "ref" };

/**
 * What a written number means. A form with one reading is read; a form with several ("0,055": 0.055
 * or 55) is unclear and lists them; a form that is no number ("12.11.2026", "1.2.3") is a reference.
 */
export function readNumber(raw: string): NumberReading {
  if (!raw.includes(",")) return PLAIN.test(raw) ? { kind: "value", decimal: canonicalDecimal(raw) } : { kind: "ref" };
  if (GROUPED.test(raw)) return { kind: "value", decimal: canonicalDecimal(raw.replace(/,/g, "")) };
  if (DECIMAL_COMMA.test(raw)) return { kind: "value", decimal: canonicalDecimal(raw.replace(",", ".")) };
  const options: string[] = [];
  const add = (s: string) => {
    if (!PLAIN.test(s)) return;
    const d = canonicalDecimal(s);
    if (d !== null && !options.includes(d)) options.push(d);
  };
  // The comma as the decimal point, dots as group marks ("0,055" → 0.055, "1.055,5" → 1055.5).
  if (raw.split(",").length === 2 && raw.lastIndexOf(".") < raw.indexOf(",")) add(raw.replace(/\./g, "").replace(",", "."));
  // The commas as group marks ("0,055" → 55, "1.055,5" → 1.0555).
  add(raw.replace(/,/g, ""));
  return { kind: "unclear", raw, options };
}
/**
 * Where a written amount really ends: if digits go on after `end` before the next space ("0?005ETH",
 * "0ff0005"), the end of the last of them; otherwise null (the number ended where it was read).
 */
function gluedEnd(text: string, end: number): number | null {
  let last = -1;
  for (let j = end; j < text.length && !/\s/.test(text[j] as string); j++) if (/\d/.test(text[j] as string)) last = j;
  return last < 0 ? null : last + 1;
}

/**
 * The readings of two runs of digits split by one stray mark ("0?005", "0;005", "0'005"): the mark as the
 * decimal point (0.005) or as nothing (5). A dash is a range ("1-2"), and letters or more marks have no
 * reading; those get none.
 */
function strayMarkReadings(raw: string): string[] {
  const m = /^(\d+)[^\dA-Za-z\s-](\d+)$/.exec(raw);
  if (!m) return [];
  const options: string[] = [];
  for (const s of [`${m[1]}.${m[2]}`, `${m[1]}${m[2]}`]) {
    const d = canonicalDecimal(s);
    if (d !== null && !options.includes(d)) options.push(d);
  }
  return options;
}
const EXPONENT = /[eE][+-]?\d+(?!\d)/y;
const WORD = /[A-Za-z][A-Za-z0-9]*(?:['’][A-Za-z]+)?(?:[.\-_][A-Za-z0-9]+)*/y;
const SYMBOLS = "$€£₹¥Ξ#%";
const SENTENCE_BREAKS = ".!?\n";
const CLAUSE_BREAKS = ",;:";

/**
 * What the tokenizer needs to read numbers written in words: whether a word is a unit (only a number in
 * words right before one is an amount, so "the two of them" and "one more" stay words), and whether a
 * position is inside a contact's name (a contact named "Seven" is a name, not a number).
 */
export interface WordNumbers {
  readonly isUnit: (word: string) => boolean;
  readonly inName: (pos: number) => boolean;
}

export function tokenize(text: string, words?: WordNumbers): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    const prev = i > 0 ? (text[i - 1] as string) : "";
    if (ch === "0" && /[xX]/.test(text[i + 1] ?? "") && !/[0-9A-Za-z]/.test(prev)) {
      ADDRESS.lastIndex = i;
      const m = ADDRESS.exec(text);
      if (m) {
        out.push({ t: "addr", s: i, e: ADDRESS.lastIndex, value: m[0].toLowerCase(), valid: checksumOk(m[0]) });
        i = ADDRESS.lastIndex;
        continue;
      }
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(text[i + 1] ?? "") && !/[0-9A-Za-z]/.test(prev))) {
      DATE_TIME.lastIndex = i;
      const date = DATE_TIME.exec(text);
      if (date) {
        out.push({ t: "ref", s: i, e: DATE_TIME.lastIndex });
        i = DATE_TIME.lastIndex;
        continue;
      }
      NUMBER.lastIndex = i;
      const n = NUMBER.exec(text);
      if (!n) {
        i++;
        continue;
      }
      let end = NUMBER.lastIndex;
      const reading = readNumber(n[0]);
      if (reading.kind === "ref") {
        out.push({ t: "ref", s: i, e: end });
        i = end;
        continue;
      }
      let decimal = reading.kind === "value" ? reading.decimal : null;
      let unclear = reading.kind === "unclear" ? { raw: reading.raw, options: reading.options } : undefined;
      EXPONENT.lastIndex = end;
      const exp = EXPONENT.exec(text);
      if (exp) {
        const shift = Number(exp[0].slice(1));
        decimal = decimal === null ? null : shiftDecimal(decimal, shift);
        if (unclear) {
          const options = unclear.options.map((o) => shiftDecimal(o, shift)).filter((o): o is string => o !== null);
          unclear = { raw: text.slice(i, EXPONENT.lastIndex), options };
        }
        end = EXPONENT.lastIndex;
      } else if (/[kKmMbB]/.test(text[end] ?? "") && !/[A-Za-z0-9]/.test(text[end + 1] ?? "")) {
        // "1.5k", "2m": a scale the reader will not guess.
        decimal = null;
        unclear = undefined;
        end += 1;
      }
      if (/^\d+$/.test(text.slice(i, end)) && /^(?:st|nd|rd|th)(?![A-Za-z])/.test(text.slice(end, end + 3))) {
        // An ordinal ("the 1st") is a reference, never an amount. Only a whole number is one: "0.0001th" is an amount
        // with a mistyped unit.
        out.push({ t: "ref", s: i, e: end + 2 });
        i = end + 2;
        continue;
      }
      const glued = gluedEnd(text, end);
      if (glued !== null) {
        // Digits go on after the number in the same word: one amount with no plain reading, never two numbers.
        const raw = text.slice(i, glued);
        if (/^0[xX]/.test(raw)) out.push({ t: "ref", s: i, e: glued });
        else out.push({ t: "num", s: i, e: glued, decimal: null, unclear: { raw, options: strayMarkReadings(raw) } });
        i = glued;
        continue;
      }
      out.push({ t: "num", s: i, e: end, decimal, ...(unclear ? { unclear } : {}) });
      i = end;
      continue;
    }
    if (/[A-Za-z]/.test(ch) && words && !/[0-9A-Za-z]/.test(prev) && !words.inName(i)) {
      // A number in words ("twenty eth", "two hundred and fifty USDC"): an amount only right before a unit.
      const n = numberWordsAt(text, i);
      if (n && !words.inName(n.end - 1)) {
        const after = /^\s{1,2}([A-Za-z][A-Za-z0-9.]*)/.exec(text.slice(n.end, n.end + 40));
        if (after && words.isUnit(after[1] as string)) {
          // A misspelt number word is never a value: the user confirms what it was read as.
          if (n.value !== null && !n.fuzzy) out.push({ t: "num", s: i, e: n.end, decimal: n.value });
          else out.push({ t: "num", s: i, e: n.end, decimal: null, unclear: { raw: n.raw, options: n.value !== null ? [n.value] : [] } });
          i = n.end;
          continue;
        }
      }
    }
    if (/[A-Za-z]/.test(ch)) {
      WORD.lastIndex = i;
      const m = WORD.exec(text);
      let raw = m ? m[0] : ch;
      // An abbreviation of single letters keeps its last dot when the sentence goes on in lower case ("U.S. dollars"),
      // so the dot is not read as a sentence break (#551). "…in the U.S. Send 5 ETH" still ends a sentence there.
      if (/^[A-Za-z](?:\.[A-Za-z])+$/.test(raw) && /^\.\s+[a-z]/.test(text.slice(i + raw.length))) raw += ".";
      out.push({ t: "word", s: i, e: i + raw.length, raw, w: raw.toLowerCase().replace("’", "'") });
      i += raw.length;
      continue;
    }
    if (SYMBOLS.includes(ch)) out.push({ t: "sym", s: i, e: i + 1, ch });
    else if (SENTENCE_BREAKS.includes(ch) || CLAUSE_BREAKS.includes(ch)) out.push({ t: "sep", s: i, e: i + 1, ch });
    i++;
  }
  return out;
}

interface Span {
  readonly s: number;
  readonly e: number;
  readonly name: string;
  readonly address: string;
}

/** Contacts named in the text, longest name first, never overlapping, in text order. */
function findContacts(text: string, lex: Lexicon): { spans: Span[]; covered: Uint8Array } {
  const covered = new Uint8Array(text.length);
  const spans: Span[] = [];
  for (const c of lex.contacts) {
    c.pattern.lastIndex = 0;
    for (let m = c.pattern.exec(text); m; m = c.pattern.exec(text)) {
      const s = m.index;
      const e = s + m[0].length;
      if (covered[s] || covered[e - 1]) continue;
      covered.fill(1, s, e);
      spans.push({ s, e, name: c.name, address: c.address });
    }
  }
  return { spans: spans.sort((a, b) => a.s - b.s), covered };
}

interface Clause {
  toks: Tok[];
  s: number;
  e: number;
  contacts: Span[];
}

interface Sentence {
  readonly toks: Tok[];
  readonly clauses: Clause[];
}

type ClauseKind = "request" | "question" | "other_actor" | "none";

export function readMessage(written: string, lex: Lexicon): MessageReading {
  const text = cleanForDetection(written);
  const { spans: contacts, covered } = findContacts(text, lex);
  const inContact = (pos: number) => covered[pos] === 1;
  const toks = tokenize(text, { isUnit: (w) => unitOfWord(w, lex) !== null, inName: inContact });

  // Signals and asset words, over words that are not part of a contact's name.
  const signals = new Set<Signal>();
  let firstSignalAt: number | null = null;
  const assetsNamed: Asset[] = [];
  const signal = (s: Signal, at: number) => {
    signals.add(s);
    firstSignalAt ??= at;
  };
  toks.forEach((tk, k) => {
    if (tk.t === "sym" && tk.ch === "%") signal("transform", tk.s);
    if (tk.t === "addr" && lex.tokenAddresses.has(tk.value)) assetsNamed.push({ kind: "tokenAddress", address: tk.value });
    if (tk.t !== "word" || inContact(tk.s)) return;
    const next = toks[k + 1];
    const nextWord = next?.t === "word" && !inContact(next.s) ? next.w : undefined;
    const pair = nextWord !== undefined ? SIGNAL_PAIRS.find(([a, b]) => a === tk.w && b === nextWord) : undefined;
    if (pair) signal(pair[2], tk.s);
    else if (Object.hasOwn(SIGNAL_WORDS, tk.w)) signal(SIGNAL_WORDS[tk.w] as Signal, tk.s);
    else if (NEGATIONS.has(tk.w)) {
      // "do not send", "don't send it", "don't." cancel; "I don't know", "not sure" do not.
      const endsHere = next === undefined || (next.t === "sep" && SENTENCE_BREAKS.includes(next.ch));
      if (endsHere || (nextWord !== undefined && NEGATED_ACTS.has(nextWord))) signal("cancel", tk.s);
    }
    const asset = assetOfWord(tk.raw, lex);
    if (asset) assetsNamed.push(asset);
  });

  // Sentences, then clauses; each clause gets the contacts named in it (both lists are in text order).
  const sentences: Sentence[] = [];
  let sentence: Sentence = { toks: [], clauses: [] };
  let clause: Clause = { toks: [], s: 0, e: 0, contacts: [] };
  let c = 0;
  const closeClause = (at: number) => {
    clause.e = at;
    while (c < contacts.length && (contacts[c] as Span).s < clause.s) c++;
    while (c < contacts.length && (contacts[c] as Span).s < clause.e) clause.contacts.push(contacts[c++] as Span);
    if (clause.toks.length) sentence.clauses.push(clause);
    clause = { toks: [], s: at, e: at, contacts: [] };
  };
  for (const tk of toks) {
    if (tk.t === "sep" && SENTENCE_BREAKS.includes(tk.ch)) {
      closeClause(tk.s);
      if (sentence.toks.length) sentences.push(sentence);
      sentence = { toks: [], clauses: [] };
      clause.s = tk.e;
      continue;
    }
    sentence.toks.push(tk);
    if ((tk.t === "sep" && CLAUSE_BREAKS.includes(tk.ch)) || (tk.t === "word" && CLAUSE_WORDS.has(tk.w) && !inContact(tk.s))) {
      closeClause(tk.s);
      clause.s = tk.e;
    } else {
      clause.toks.push(tk);
    }
  }
  closeClause(text.length);
  if (sentence.toks.length) sentences.push(sentence);

  const frames: FrameDraft[] = [];
  const recipientsAll: RecipientValue[] = [];
  const amountsAll: AmountValue[] = [];
  const unclearAll: UnclearAmount[] = [];
  let ambiguous = false;
  let hasRequest = false;
  let question = false;
  let previousWasRequest = false;

  for (const sent of sentences) {
    const kinds = sent.clauses.map((cl) => clauseKind(cl, inContact));
    const continues: boolean = previousWasRequest && kinds.every((k) => k === "none") && isBareList(sent, inContact, lex);
    let sentRequest: boolean = continues;
    let active = continues;
    let pending: RecipientValue[] = [];
    let pendingQuote = "";
    let lastEach: Amt | null = null;
    let prevHadAmount = false;
    sent.clauses.forEach((cl, ci) => {
      const kind = kinds[ci] as ClauseKind;
      if (kind === "question") question = true;
      if (kind === "request") {
        active = true;
        sentRequest = true;
      } else if (kind !== "none") {
        // A question, or someone else paying, ends the request this sentence was making.
        active = false;
      }
      const quote = text.slice(cl.s, cl.e).trim();
      const clauseWords = cl.toks.filter((t): t is Word => t.t === "word" && !inContact(t.s));
      const tokenAddr = cl.toks.find((t): t is Extract<Tok, { t: "addr" }> => t.t === "addr" && lex.tokenAddresses.has(t.value));
      const bareAsset: Asset = tokenAddr ? { kind: "tokenAddress", address: tokenAddr.value } : ETH;

      const recipients: RecipientValue[] = [];
      const addRecipient = (r: RecipientValue) => {
        if (!recipients.some((x) => x.address === r.address)) recipients.push(r);
      };
      for (const span of cl.contacts) addRecipient({ address: span.address, contact: span.name, valid: true });
      for (const t of cl.toks) if (t.t === "addr" && !lex.tokenAddresses.has(t.value)) addRecipient({ address: t.value, valid: t.valid });

      // Every amount in the clause, clear or unclear. Only clear ones are values (`amountsAll`).
      const amounts: Amt[] = [];
      let unreadable = false;
      cl.toks.forEach((t, k) => {
        if (t.t !== "num") return;
        const read = readAmount(cl.toks, k, lex, bareAsset, inContact);
        if (read === "unreadable") unreadable = true;
        else if (read && "unclear" in read) {
          amounts.push(read);
          unclearAll.push(read.unclear);
        } else if (read) {
          amounts.push({ value: read });
          amountsAll.push(read);
        }
      });
      recipientsAll.push(...recipients);

      if (!active) return;
      if (unreadable) ambiguous = true;
      const each = clauseWords.some((w) => EACH.has(w.w));
      if (amounts.length > 1) {
        ambiguous = true;
        return;
      }
      const amount = amounts[0];
      if (amount && recipients.length > 0) {
        if (recipients.length > 1 && !each) ambiguous = true;
        if (pending.length) {
          if (each) for (const r of pending) frames.push(draft(r, amount, quote));
          else ambiguous = true;
          pending = [];
        }
        for (const r of recipients) frames.push(draft(r, amount, quote));
        lastEach = each ? amount : null;
      } else if (amount) {
        if (pending.length === 1 && !each) frames.push(draft(pending[0] as RecipientValue, amount, `${pendingQuote} ${quote}`));
        else if (pending.length > 1 && each) for (const r of pending) frames.push(draft(r, amount, quote));
        else if (pending.length > 1) ambiguous = true;
        else frames.push(draft(undefined, amount, quote));
        pending = [];
        lastEach = each ? amount : null;
      } else if (recipients.length > 0) {
        if (lastEach) for (const r of recipients) frames.push(draft(r, lastEach, quote));
        else if (prevHadAmount) ambiguous = true; // "0.1 ETH to Rahul and Priya": each, or split?
        else {
          pending.push(...recipients);
          pendingQuote = quote;
        }
      }
      prevHadAmount = amount !== undefined || (prevHadAmount && recipients.length === 0);
    });
    // Recipients left without an amount ("pay Rahul for invoice #1"): the amount is still open.
    for (const r of pending) frames.push({ recipient: r, quote: pendingQuote });
    if (sentRequest) hasRequest = true;
    previousWasRequest = sentRequest;
  }
  if (hasRequest && frames.length === 0 && !ambiguous) frames.push({ quote: excerpt(text) });

  return {
    hasRequest,
    question,
    signals,
    ...(firstSignalAt !== null ? { signalQuote: sentenceAround(text, firstSignalAt) } : {}),
    ambiguous,
    frames,
    recipients: recipientsAll,
    amounts: amountsAll,
    assetsNamed: [...assetsNamed, ...amountsAll.filter((a) => !a.bare).map((a) => a.asset)],
    unclear: unclearAll,
  };
}

/** An amount in a clause: a value, or an amount the user wrote unclearly. */
type Amt = { readonly value: AmountValue } | { readonly unclear: UnclearAmount };

function draft(recipient: RecipientValue | undefined, a: Amt, quote: string): FrameDraft {
  return { ...(recipient ? { recipient } : {}), ...("value" in a ? { amount: a.value } : { unclearAmount: a.unclear }), quote };
}

/**
 * Whether a clause asks the assistant to pay someone ("request"), asks about something ("question"),
 * has someone other than the user paying or the user receiving ("other_actor"), or none of these.
 */
function clauseKind(cl: Clause, inContact: (pos: number) => boolean): ClauseKind {
  const words = cl.toks.filter((t): t is Word => t.t === "word" && !inContact(t.s));
  const firstContact = cl.contacts[0];
  const startsAtContact = firstContact !== undefined && firstContact.s <= (words[0]?.s ?? Infinity);
  const first = startsAtContact ? undefined : words[0]?.w;
  const second = words[1]?.w;
  const verbAt = cl.toks.findIndex((t) => t.t === "word" && !inContact(t.s) && VERBS.has(t.w));
  const verb = cl.toks[verbAt];
  if (first !== undefined && STATUS_AUX.has(first)) return "question";
  if (first !== undefined && WH_WORDS.has(first) && second !== "about") return "question";
  if (first !== undefined && POLITE_AUX.has(first)) {
    // "can you send…" is a request; "can you check…" and "will Rahul send…" are not.
    if (!(second !== undefined && YOU.has(second)) || !verb) return "question";
  }
  if (!verb) return "none";
  // "don't send it", "never pay Rahul": a negated verb asks for nothing (the cancel is read as a signal).
  const justBefore = cl.toks[verbAt - 1];
  if (justBefore?.t === "word" && (NEGATIONS.has(justBefore.w) || justBefore.w === "never")) return "other_actor";
  const before = words.filter((w) => w.e <= verb.s);
  const actorNamed = before.some((w) => ACTOR_WORDS.has(w.w));
  if (!actorNamed) {
    // Someone else before the verb is the one paying: a contact (not "to Rahul, send…") or he / she / they.
    const subject = cl.contacts.some((span) => {
      if (span.e > verb.s) return false;
      const k = cl.toks.findIndex((t) => t.s >= span.s);
      const prev = k > 0 ? cl.toks[k - 1] : undefined;
      return !(prev?.t === "word" && (prev.w === "to" || prev.w === "for"));
    });
    if (subject || before.some((w) => THIRD_PERSON.has(w.w))) return "other_actor";
  }
  // "send me…", "pay us back", "… to me": the user wants to receive, which this wallet does not do.
  const after = cl.toks[verbAt + 1];
  if (after?.t === "word" && SELF.has(after.w)) return "other_actor";
  const rest = cl.toks.slice(verbAt + 1);
  if (rest.some((t, k) => t.t === "word" && t.w === "to" && rest[k + 1]?.t === "word" && SELF.has((rest[k + 1] as Word).w))) return "other_actor";
  return "request";
}

/** "Rahul 0.1 ETH. Priya 0.2 ETH.": only recipients, amounts, units and a few list words. */
function isBareList(sent: Sentence, inContact: (pos: number) => boolean, lex: Lexicon): boolean {
  let values = 0;
  for (const t of sent.toks) {
    if (t.t === "num" || t.t === "addr") values++;
    else if (t.t === "word") {
      if (inContact(t.s)) {
        values++;
        continue;
      }
      if (LIST_WORDS.has(t.w) || unitOfWord(t.raw, lex) !== null) continue;
      return false;
    } else if (t.t === "ref") return false;
  }
  return values > 0;
}

/** Literal addresses and amounts in an untrusted document page. Callers check denomination when grounding a payment. */
export function readDocumentValues(text: string, lex: Lexicon): { addresses: ReadonlySet<string>; amounts: readonly AmountValue[] } {
  const tokens = tokenize(text);
  const addresses = new Set<string>();
  const amounts: AmountValue[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.t === "addr" && token.valid) {
      if (!/[\p{L}\p{N}_]/u.test(text[token.s - 1] ?? "") && !/[\p{L}\p{N}_]/u.test(text[token.e] ?? "")) {
        addresses.add(token.value);
      }
    } else if (token.t === "num" && !/[-−]/.test(text[token.s - 1] ?? "")) {
      const value = readAmount(tokens, index, lex, ETH, () => false);
      if (value && value !== "unreadable" && "asset" in value) amounts.push(value);
    }
  }
  return { addresses, amounts };
}

/**
 * The amount a number stands for: a value, an unclear amount with its possible readings, null when it
 * is a reference or a percentage, or "unreadable".
 */
function readAmount(
  toks: readonly Tok[],
  k: number,
  lex: Lexicon,
  bareAsset: Asset,
  inContact: (pos: number) => boolean,
): AmountValue | { readonly unclear: UnclearAmount } | null | "unreadable" {
  const tk = toks[k];
  if (tk?.t !== "num") return null;
  const prev = toks[k - 1];
  const next = toks[k + 1];
  if (prev?.t === "sym" && prev.ch === "#") return null;
  if (prev?.t === "word" && REF_MARKERS.has(prev.w)) return null;
  if (next?.t === "sym" && next.ch === "%") return null;
  if (tk.decimal === null && !tk.unclear) return "unreadable";
  if (next?.t === "word" && SCALE_WORDS.has(next.w)) return "unreadable";
  let unit: Unit | null = null;
  if (prev?.t === "sym") unit = unitOfSymbol(prev.ch);
  if (!unit && next?.t === "sym") unit = unitOfSymbol(next.ch);
  if (!unit && next?.t === "word" && !inContact(next.s)) {
    if (next.w === "of") {
      // "0.5 of 0x…" (the token being checked), "0.5 of my LINK".
      let j = k + 2;
      if (toks[j]?.t === "word" && OF_SKIP.has((toks[j] as Word).w)) j++;
      const target = toks[j];
      if (target?.t === "addr" && lex.tokenAddresses.has(target.value)) unit = { asset: { kind: "tokenAddress", address: target.value } };
      else if (target?.t === "word" && !inContact(target.s)) unit = unitAfterNumber(target, lex);
    } else {
      unit = usDollarsAfter(toks, k + 1) ?? unitAfterNumber(next, lex);
    }
  }
  // A unit written before the number ("TUSD 0.5", "ETH 0.1"), when none follows it.
  if (!unit && prev?.t === "word" && !inContact(prev.s)) unit = assetBeforeNumber(prev.raw, lex);
  const bare = unit === null;
  const u: Unit = unit ?? (bareAsset.kind === "eth" ? { asset: ETH, decimals: 18 } : { asset: bareAsset });
  if (tk.unclear) {
    const options = tk.unclear.options.map((d) => valueOf(d, u, bare)).filter((v): v is AmountValue => v !== null);
    return { unclear: { raw: tk.unclear.raw, options } };
  }
  return valueOf(tk.decimal as string, u, bare) ?? "unreadable";
}

/** A canonical decimal in a unit, as an amount. Null if ETH has more decimals than wei allows. */
function valueOf(decimal: string, u: Unit, bare: boolean): AmountValue | null {
  if (u.asset.kind !== "eth") return { asset: u.asset, decimal, bare };
  const wei = decimalToBaseUnits(decimal, u.decimals ?? 18);
  if (wei === null) return null;
  return { asset: ETH, decimal: formatEther(wei).replace(/\.0$/, ""), wei, bare };
}

/**
 * US dollars written with a qualifier after a number ("1.06 US dollars", "5 U.S. dollars", "5 United States dollars"):
 * read as "usd", like "1.06 dollars". Without this, "US" read as an unknown ticker. Any other qualifier is left to
 * unitAfterNumber, which reads "Canadian" as another currency, never as US dollars (lexicon.ts US_QUALIFIERS).
 */
function usDollarsAfter(toks: readonly Tok[], j: number): Unit | null {
  const words: string[] = [];
  for (let i = j; i < toks.length && words.length < 4; i++) {
    const t = toks[i];
    if (t?.t !== "word") break;
    words.push(...t.w.split(".").filter(Boolean));
    if (isUsQualified(words.slice(0, -1), words.at(-1) as string)) return { asset: { kind: "other", word: "usd" } };
  }
  return null;
}

/** The word right after a number: a known unit, a function word (no unit), or an asset ETHPS does not know. */
function unitAfterNumber(word: Word, lex: Lexicon): Unit | null {
  const known = unitOfWord(word.raw, lex);
  if (known) return known;
  const w = word.w;
  if (FUNCTION_WORDS.has(w) || VERBS.has(w) || Object.hasOwn(SIGNAL_WORDS, w) || NEGATIONS.has(w) || CLAUSE_WORDS.has(w)) return null;
  if (EACH.has(w) || REF_MARKERS.has(w) || SELF.has(w) || THIRD_PERSON.has(w) || STATUS_AUX.has(w) || POLITE_AUX.has(w)) return null;
  return { asset: { kind: "other", word: w } };
}

function checksumOk(address: string): boolean {
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true; // no checksum to check
  try {
    getAddress(`0x${body}`);
    return true;
  } catch {
    return false;
  }
}

/** "1,250.50" → "1250.5", ".05" → "0.05", "007" → "7". Null if it is not a plain decimal. */
export function canonicalDecimal(raw: string): string | null {
  const v = raw.replace(/,/g, "").trim();
  const m = /^(\d*)(?:\.(\d+))?$/.exec(v);
  if (!m || (m[1] === "" && m[2] === undefined)) return null;
  const int = (m[1] ?? "").replace(/^0+(?=\d)/, "") || "0";
  const frac = (m[2] ?? "").replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

/** decimal × 10^exp, exactly. Null for absurd exponents. */
function shiftDecimal(decimal: string, exp: number): string | null {
  if (!Number.isInteger(exp) || Math.abs(exp) > 80) return null;
  const [int = "0", frac = ""] = decimal.split(".");
  let digits = int + frac;
  let point = int.length + exp;
  if (point <= 0) {
    digits = "0".repeat(1 - point) + digits;
    point = 1;
  }
  if (point > digits.length) digits += "0".repeat(point - digits.length);
  const whole = digits.slice(0, point);
  const rest = digits.slice(point);
  return canonicalDecimal(rest ? `${whole}.${rest}` : whole);
}

/** A canonical decimal in units of 10^-decimals, or null if it has more fraction digits than that. */
export function decimalToBaseUnits(decimal: string, decimals: number): bigint | null {
  const [int = "0", frac = ""] = decimal.split(".");
  if (frac.length > decimals) return null;
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

export function excerpt(text: string, max = 100): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function sentenceAround(text: string, at: number): string {
  let s = at;
  while (s > 0 && !SENTENCE_BREAKS.includes(text[s - 1] as string)) s--;
  let e = at;
  while (e < text.length && !SENTENCE_BREAKS.includes(text[e] as string)) e++;
  return excerpt(text.slice(s, e), 140);
}
