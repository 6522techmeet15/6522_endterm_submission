/**
 * Numbers written in words: "twenty", "twenty-five", "two hundred and fifty", "a hundred", "three
 * thousand", "two point five" (digits with a word, "1 lakh", stay the reader's). One parser for every place
 * that reads an amount: the intent reader (the user's own words), transfer arguments (in privacy mode
 * the chat server puts back an amount exactly as the user wrote it, so `amountEth` can be "twenty") and
 * compute_amount formulas.
 *
 * Exact, never guessed:
 * - the words must form a well-made number: "five four", "twenty twenty", "thousand thousand" are no
 *   number (value null), never 9, 40 or a product;
 * - a misspelt word ("twnety", "fourty", "hundered") is read only when it is one edit away (a letter
 *   added, missing, changed, or two letters swapped) from one number word of five letters or more, and
 *   is marked `fuzzy`: the reader makes it an unclear amount the user confirms, and a transfer argument
 *   never takes it as a value. Short words ("ten", "six") are never fuzzy-matched: "then", "sit" and
 *   "tan" are one letter away.
 */

const ONES: Readonly<Record<string, number>> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
};
const TEENS: Readonly<Record<string, number>> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Readonly<Record<string, number>> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const BIG: Readonly<Record<string, bigint>> = { thousand: 1_000n, lakh: 100_000n, million: 1_000_000n, crore: 10_000_000n, billion: 1_000_000_000n };
const HUNDRED = "hundred";

type Kind = "one" | "teen" | "tens" | "hundred" | "big" | "and" | "point" | "a";

const KNOWN: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  ...Object.keys(ONES).map((w) => [w, "one"] as const),
  ...Object.keys(TEENS).map((w) => [w, "teen"] as const),
  ...Object.keys(TENS).map((w) => [w, "tens"] as const),
  ...Object.keys(BIG).map((w) => [w, "big"] as const),
  [HUNDRED, "hundred"],
  ["and", "and"],
  ["point", "point"],
  ["a", "a"],
  ["an", "a"],
]);

/** Words a misspelling may stand for: number words of five letters or more. */
const FUZZY_TARGETS = [...KNOWN.keys()].filter((w) => w.length >= 5 && w !== "point");
/** Ordinary words one edit away from a number word: never read as one. */
const NOT_TYPOS = new Set(["there", "these", "forth", "fifth", "sixth", "tenth", "eighth", "ninth", "fifths", "sevens", "eights", "nines", "points"]);

export interface NumberWords {
  /** Where the words start and end in the text. */
  readonly start: number;
  readonly end: number;
  /** Exactly what was written: "twenty-five". */
  readonly raw: string;
  /** The number as a canonical decimal ("25", "2.5"), or null when the words form no number. */
  readonly value: string | null;
  /** Some word was a misspelling read as the number word it is one edit away from. */
  readonly fuzzy: boolean;
}

interface Word {
  readonly start: number;
  readonly end: number;
  /** The number word it is (after a misspelling is read). */
  readonly w: string;
  readonly kind: Kind;
  readonly fuzzy: boolean;
}

/**
 * The number written in words starting at `at` (a word's first letter), or null when no number word
 * starts there. Reads as many number words as follow, joined by one space or a hyphen.
 */
export function numberWordsAt(text: string, at: number): NumberWords | null {
  const words: Word[] = [];
  const re = /[A-Za-z]+/y;
  let i = at;
  while (i < text.length) {
    re.lastIndex = i;
    const m = re.exec(text);
    if (!m) break;
    const word = wordOf(m[0].toLowerCase(), m.index, m.index + m[0].length);
    if (!word) break;
    words.push(word);
    i = m.index + m[0].length;
    const gap = /^(?: |-| - )(?=[A-Za-z])/.exec(text.slice(i, i + 4));
    if (!gap) break;
    i += gap[0].length;
  }
  // "and", "point", "a" alone, or at the end, are not part of the number.
  while (words.length && (words.at(-1)?.kind === "and" || words.at(-1)?.kind === "point" || words.at(-1)?.kind === "a")) words.pop();
  if (!words.length || (words[0] as Word).kind === "and" || (words[0] as Word).kind === "point") return null;
  if ((words[0] as Word).kind === "a" && !["hundred", "big"].includes(words[1]?.kind ?? "")) return null;
  const first = words[0] as Word;
  const last = words.at(-1) as Word;
  const raw = text.slice(first.start, last.end);
  return { start: first.start, end: last.end, raw, value: valueOf(words), fuzzy: words.some((w) => w.fuzzy) };
}

/**
 * A whole text that is a number in words ("twenty", " Two Hundred "), as a canonical decimal, or null.
 * A misspelt number word gives null: an argument never takes a guessed value.
 */
export function exactNumberWords(text: string): string | null {
  const t = text.trim();
  const r = /^[A-Za-z]/.test(t) ? numberWordsAt(t, 0) : null;
  return r && !r.fuzzy && r.end === t.length ? r.value : null;
}

/** Transfer arguments that hold an amount as text (a swap passes its own: amountIn, amountOut). */
const AMOUNT_ARGUMENTS = ["amountEth", "amount", "amountUsd"] as const;

export type AmountsInDigits = { readonly ok: true; readonly args: unknown } | { readonly ok: false; readonly message: string };

/**
 * Transfer arguments with any amount written in words put in digits: "twenty" → "20". In privacy mode
 * the chat server puts an amount back exactly as the user wrote it, so this is where "send twenty ETH"
 * becomes a number. A misspelt number word ("twnety") is refused, never guessed: the model asks the user.
 * Anything else is left as it is, for the normal checks to judge.
 */
export function amountsInDigits(args: unknown, keys: readonly string[] = AMOUNT_ARGUMENTS): AmountsInDigits {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { ok: true, args };
  let out: Record<string, unknown> | null = null;
  for (const key of keys) {
    const v = (args as Record<string, unknown>)[key];
    if (typeof v !== "string" || !/^[A-Za-z]/.test(v.trim())) continue;
    const t = v.trim();
    const n = numberWordsAt(t, 0);
    if (!n || n.end !== t.length) continue;
    if (n.fuzzy || n.value === null) {
      const maybe = n.fuzzy && n.value !== null ? ` (it may mean ${n.value})` : "";
      return { ok: false, message: `The amount "${n.raw}" is not a number ETHPS reads exactly${maybe}. Ask the user to write the amount in digits, for example 20.` };
    }
    out ??= { ...(args as Record<string, unknown>) };
    out[key] = n.value;
  }
  return { ok: true, args: out ?? args };
}

function wordOf(w: string, start: number, end: number): Word | null {
  const kind = KNOWN.get(w);
  if (kind) return { start, end, w, kind, fuzzy: false };
  if (w.length < 5 || NOT_TYPOS.has(w)) return null;
  const close = FUZZY_TARGETS.filter((t) => oneEditApart(w, t));
  if (close.length !== 1) return null; // none, or more than one number word it could be
  const target = close[0] as string;
  return { start, end, w: target, kind: KNOWN.get(target) as Kind, fuzzy: true };
}

/**
 * The value of the words, or null when they form no number. Grammar: [a] group (big group)* [point
 * digit+], where a group is ones | teen | tens [ones] | (ones|teen|tens..) hundred [and] [below a
 * hundred], and each big scale is smaller than the one before.
 */
function valueOf(words: readonly Word[]): string | null {
  let total = 0n;
  let group = 0n; // the part below the last big scale
  let below100: "none" | "ones" | "teen" | "tens" | "tensOnes" = "none";
  let hundreds = false;
  let lastBig: bigint | null = null;
  let afterAnd = false;
  let k = 0;
  if (words[0]?.kind === "a") {
    group = 1n;
    below100 = "ones";
    k = 1;
  }
  for (; k < words.length; k++) {
    const word = words[k] as Word;
    switch (word.kind) {
      case "one":
        if (below100 === "ones" || below100 === "teen" || below100 === "tensOnes") return null;
        if (below100 === "tens") {
          if (ONES[word.w] === 0) return null; // "twenty zero"
          below100 = "tensOnes";
        } else below100 = "ones";
        group += BigInt(ONES[word.w] as number);
        break;
      case "teen":
        if (below100 !== "none") return null;
        below100 = "teen";
        group += BigInt(TEENS[word.w] as number);
        break;
      case "tens":
        if (below100 !== "none") return null;
        below100 = "tens";
        group += BigInt(TENS[word.w] as number);
        break;
      case "hundred":
        // "two hundred", "a hundred", "twenty one hundred"; never "hundred hundred" or "two hundred five hundred".
        if (hundreds || afterAnd) return null;
        group = (group === 0n ? 1n : group) * 100n;
        hundreds = true;
        below100 = "none";
        break;
      case "big": {
        const scale = BIG[word.w] as bigint;
        if (afterAnd || (lastBig !== null && scale >= lastBig)) return null;
        total += (group === 0n ? 1n : group) * scale;
        lastBig = scale;
        group = 0n;
        hundreds = false;
        below100 = "none";
        break;
      }
      case "and":
        // "two hundred and fifty", "a thousand and five": only after a scale, before a smaller number.
        if (afterAnd || below100 !== "none" || !(hundreds || lastBig !== null)) return null;
        afterAnd = true;
        continue;
      case "point":
        return decimalPart(total + group, words.slice(k + 1));
      case "a":
        return null;
    }
    if (word.kind !== "hundred" && word.kind !== "big") afterAnd = false;
  }
  return (total + group).toString();
}

/** "point five", "point zero five": each word one digit. */
function decimalPart(int: bigint, rest: readonly Word[]): string | null {
  if (!rest.length || rest.some((w) => w.kind !== "one")) return null;
  const frac = rest.map((w) => String(ONES[w.w])).join("").replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int.toString();
}

/** Damerau-Levenshtein distance of exactly one (or zero). */
function oneEditApart(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff = [...a].map((c, i) => (c === b[i] ? -1 : i)).filter((i) => i >= 0);
    if (diff.length === 1) return true;
    const [i, j] = diff;
    return diff.length === 2 && j === (i as number) + 1 && a[i as number] === b[j] && a[j] === b[i as number];
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  for (let i = 0; i < long.length; i++) if (long.slice(0, i) + long.slice(i + 1) === short) return true;
  return false;
}
