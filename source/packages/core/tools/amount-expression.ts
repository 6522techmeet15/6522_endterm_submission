/**
 * The `compute_amount` tool's arithmetic: an amount worked out from a formula the model writes
 * ("0.0003 * 10", "(1.5 - 0.2) / 4", "0.02 * 15%", "min(0.1, 0.25)"), done by code so the model never
 * does maths on amounts, nor compares them: min and max pick the smaller or larger, so "is my balance
 * enough?" is answered by code. In privacy mode the model writes placeholders ("<AMT_1> * 10") and the
 * chat server puts the user's values back before the call reaches the page, so the formula holds real
 * numbers here.
 *
 * Exact: every value is a fraction of two bigints, so "0.1 + 0.2" is 0.3 and "1 / 3" is known to be
 * inexact. The result is cut (never rounded up) to 18 decimals, ETH's smallest unit, so a worked-out
 * amount is never more than the formula says. No `eval`, no floating point.
 *
 * The intent layer runs the same function on the call's own arguments (layer/record.ts), so the card
 * shows the formula code read, not what the model says it computed.
 */

import { numberWordsAt } from "../intent/number-words.js";

export const COMPUTE_AMOUNT_TOOL = "compute_amount";

/** Decimals the result keeps: ETH's 18. */
export const RESULT_DECIMALS = 18;
/*
 * The decimals a result is cut to for the field it goes into (compute_amount's `for`): whole cents for amountUsd, which
 * takes at most two (#551: 100 / 95 = 1.052631578947368421 was refused as amountUsd), 18 otherwise. A token amount is
 * cut to the token's decimals where the proposal is checked (intent/layer/formula.ts).
 */
/** The proposal fields compute_amount's `for` names (tool-specs.ts). */
export const AMOUNT_FIELDS = ["amountEth", "amount", "amountIn", "amountOut", "amountUsd"] as const;
/** The decimals for a compute_amount call's `for`: whole cents for amountUsd, ETH's 18 for any other field or none. */
export const decimalsFor = (field: unknown): number => (field === "amountUsd" ? 2 : RESULT_DECIMALS);
const MAX_CHARS = 200;
const MAX_NUMBERS = 8;
const MAX_DEPTH = 8;
const MAX_DIGITS = 40;

export type AmountExpressionResult =
  | {
      readonly ok: true;
      /** The result as a canonical decimal ("0.003"), cut to 18 decimals. */
      readonly value: string;
      /** False when the result had more than 18 decimals ("1 / 3") and was cut. */
      readonly exact: boolean;
      /** Every number in the formula, as canonical decimals, in the order written. */
      readonly operands: readonly string[];
      /** The unit written next to the numbers ("ETH"), when one was. */
      readonly unit?: string;
      /** The formula as code read it, for the card: "0.0003 × 10". */
      readonly text: string;
    }
  | { readonly ok: false; readonly message: string };

interface Fraction {
  readonly n: bigint;
  readonly d: bigint;
}

type Token =
  | { readonly t: "num"; readonly value: Fraction; readonly text: string }
  | { readonly t: "op"; readonly op: "+" | "-" | "*" | "/" }
  | { readonly t: "fn"; readonly fn: "min" | "max" }
  | { readonly t: "," }
  | { readonly t: "%" }
  | { readonly t: "(" }
  | { readonly t: ")" };

class ExpressionError extends Error {}

const OPS: Readonly<Record<string, "+" | "-" | "*" | "/">> = { "+": "+", "-": "-", "−": "-", "*": "*", "×": "*", "·": "*", "/": "/", "÷": "/" };
const SHOW: Readonly<Record<"+" | "-" | "*" | "/", string>> = { "+": "+", "-": "−", "*": "×", "/": "÷" };
/**
 * A plain number, or one with thousands in groups of three ("1,250.5"). "0,055" is no such group: it
 * stops at the comma and is refused, as the intent reader leaves it unclear.
 */
const NUMBER = /(?:[1-9]\d{0,2}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+/y;
/** min( ) or max( ), as a word of its own. */
const FUNCTION = /(min|max)(?![A-Za-z0-9])/iy;
/** A unit word right after a number ("0.5 ETH", "10usdc"): letters only, never "e18" of "1e18". */
const UNIT = /[A-Za-z]{1,12}(?![A-Za-z0-9])/y;
/**
 * Words after a number that change its value ("10 percent", "2k", "5 gwei", "3 times"). Read as a unit
 * they would be dropped and the amount silently wrong, so they are refused: the model writes the maths.
 */
const NOT_UNITS = new Set([
  "percent", "pct", "k", "m", "b", "bn", "thousand", "thousands", "million", "millions", "billion", "billions",
  "lakh", "lakhs", "crore", "crores", "grand", "dozen", "hundred", "hundreds", "wei", "kwei", "mwei", "gwei",
  "szabo", "finney", "times", "x", "e",
]);

/** Works out `expression`. See the file comment for what it accepts. */
export function evaluateAmountExpression(expression: unknown, decimals: number = RESULT_DECIMALS): AmountExpressionResult {
  if (typeof expression !== "string" || expression.trim() === "") return fail("Give the formula as text, for example \"0.02 / 2\".");
  if (expression.length > MAX_CHARS) return fail(`The formula is longer than ${MAX_CHARS} characters.`);
  try {
    const { tokens, units } = tokenize(expression);
    const numbers = tokens.filter((t): t is Extract<Token, { t: "num" }> => t.t === "num");
    if (numbers.length === 0) return fail("The formula has no number in it.");
    if (numbers.length > MAX_NUMBERS) return fail(`The formula has more than ${MAX_NUMBERS} numbers.`);
    const distinctUnits = [...new Set(units.map((u) => u.toUpperCase()))];
    if (distinctUnits.length > 1) return fail(`The formula mixes units (${distinctUnits.join(", ")}). Work out one asset at a time.`);
    checkPercentOnce(tokens);
    const parser = new Parser(tokens);
    const value = parser.parse();
    if (value.n <= 0n) return fail("The result is zero or less, so it is not an amount to send.");
    // Cut down, never rounded up: a worked-out amount is never more than the formula says.
    const scaled = (value.n * 10n ** BigInt(decimals)) / value.d;
    if (scaled === 0n) return fail(decimals === RESULT_DECIMALS ? "The result is smaller than the smallest amount (1 wei)." : "The result is smaller than one cent.");
    const exact = (value.n * 10n ** BigInt(decimals)) % value.d === 0n;
    const unit = units[0];
    return {
      ok: true,
      value: fixedToDecimal(scaled, decimals),
      exact,
      operands: numbers.map((n) => n.text),
      ...(unit !== undefined ? { unit: unit.toUpperCase() } : {}),
      text: show(tokens),
    };
  } catch (error) {
    if (error instanceof ExpressionError) return fail(error.message);
    throw error;
  }
}

function tokenize(src: string): { tokens: Token[]; units: string[] } {
  const tokens: Token[] = [];
  const units: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const fn = functionAt(src, i);
    if (fn) {
      tokens.push({ t: "fn", fn });
      i += fn.length;
      continue;
    }
    const num = numberAt(src, i);
    if (num) {
      const { raw, plain } = num;
      i = num.end;
      if (plain.replace(".", "").length > MAX_DIGITS) throw new ExpressionError("A number in the formula is too long.");
      tokens.push({ t: "num", value: toFraction(plain), text: canonical(plain) });
      // A unit right after the number ("0.5 ETH"), with at most one space.
      let j = i;
      if (src[j] === " ") j++;
      UNIT.lastIndex = j;
      const unit = UNIT.exec(src);
      if (unit && NOT_UNITS.has(unit[0].toLowerCase())) {
        throw new ExpressionError(`"${raw} ${unit[0]}" changes the number, so it is not read as a unit. Write it with + − × ÷ ( ) % instead.`);
      }
      if (unit && !functionAt(src, j)) {
        units.push(unit[0]);
        i = j + unit[0].length;
      }
      continue;
    }
    const op = OPS[ch];
    if (op) tokens.push({ t: "op", op });
    else if (ch === "%") tokens.push({ t: "%" });
    else if (ch === "(" || ch === ")" || ch === ",") tokens.push({ t: ch });
    else if (/[A-Za-z]/.test(ch)) throw new ExpressionError(`The formula has a word in it ("${wordAt(src, i)}"). Write numbers in digits and only + − × ÷ ( ) %, min( ) and max( ).`);
    else throw new ExpressionError(`"${ch}" is not allowed in a formula. Use numbers, + − × ÷ ( ) %, min( ) and max( ).`);
    i++;
  }
  return { tokens, units };
}

/**
 * A percentage is applied once. In privacy mode a placeholder can stand for "10%" with its sign, which
 * the model cannot see, so it may write "<AMT_2>%" (10%%) or "<AMT_1> * <AMT_2> / 100" (10% ÷ 100): both
 * take the percentage twice, a hundred times too little. Seen in a live run of the earlier compute tool.
 * Neither is ever meant, so both are refused with what to write instead.
 */
function checkPercentOnce(tokens: readonly Token[]): void {
  const percents = tokens.filter((t) => t.t === "%").length;
  if (percents === 0) return;
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k] as Token;
    const next = tokens[k + 1];
    if (tk.t === "%" && next?.t === "%") throw new ExpressionError("A percentage is written twice (%%): the value already has its % sign. Write it once.");
    if (tk.t !== "op" || next?.t !== "num" || tokens[k + 2]?.t === "%") continue;
    const by100 = tk.op === "/" && next.value.n === 100n && next.value.d === 1n;
    const byHundredth = tk.op === "*" && next.value.n === 1n && next.value.d === 100n;
    if (by100 || byHundredth) {
      throw new ExpressionError("The formula has a percentage and also divides by 100, which takes the percentage twice. A value with a % sign is already divided by 100: drop the extra ÷ 100.");
    }
  }
}

function functionAt(src: string, i: number): "min" | "max" | null {
  if (/[A-Za-z0-9]/.test(src[i - 1] ?? "")) return null;
  FUNCTION.lastIndex = i;
  return (FUNCTION.exec(src)?.[1]?.toLowerCase() as "min" | "max" | undefined) ?? null;
}

/**
 * A number at `i`: digits ("1,250.5"), or words exactly as the user wrote them ("twenty", which the chat
 * server puts back for `<AMT_1>`). A misspelt number word is refused, never guessed.
 */
function numberAt(src: string, i: number): { raw: string; plain: string; end: number } | null {
  NUMBER.lastIndex = i;
  const digits = NUMBER.exec(src);
  if (digits) {
    const end = i + digits[0].length;
    // "1.2.3" is not one number, and "0,055" may be a decimal comma (a placeholder put back as the user wrote
    // it), so it is never read as two numbers. After a number that has its decimal point ("0.05,0.1"), a comma
    // can only separate min( ) or max( ) numbers.
    const next = src.slice(end, end + 2);
    if (/^[\d.]/.test(next) || (/^,[\d.]/.test(next) && !digits[0].includes("."))) {
      throw new ExpressionError(`"${digits[0]}${src[end]}…" is not a number this can read. Write numbers with a dot as the decimal point, and a space after each comma in min( ) or max( ).`);
    }
    return { raw: digits[0], plain: digits[0].replace(/,/g, ""), end };
  }
  if (!/[A-Za-z]/.test(src[i] ?? "") || /[A-Za-z0-9]/.test(src[i - 1] ?? "")) return null;
  const words = numberWordsAt(src, i);
  if (!words) return null;
  if (words.fuzzy || words.value === null) {
    throw new ExpressionError(`"${words.raw}" is not a number this reads exactly. Ask the user to write the amount in digits.`);
  }
  return { raw: words.raw, plain: words.value, end: words.end };
}

/**
 * expr := term (("+"|"-") term)*; term := factor (("*"|"/") factor)*; factor := primary "%"?;
 * primary := number | "(" expr ")" | ("min"|"max") "(" expr ("," expr)+ ")". At most 8 numbers, so at most 8 arguments.
 */
class Parser {
  #at = 0;
  #depth = 0;
  constructor(private readonly tokens: readonly Token[]) {}

  parse(): Fraction {
    const v = this.#expr();
    if (this.tokens[this.#at]?.t === ",") throw new ExpressionError(COMMA_OUTSIDE);
    if (this.#at < this.tokens.length) throw new ExpressionError("The formula has something extra after its end.");
    return v;
  }

  #expr(): Fraction {
    let v = this.#term();
    for (let tk = this.tokens[this.#at]; tk?.t === "op" && (tk.op === "+" || tk.op === "-"); tk = this.tokens[this.#at]) {
      this.#at++;
      const r = this.#term();
      v = tk.op === "+" ? add(v, r) : add(v, { n: -r.n, d: r.d });
    }
    return v;
  }

  #term(): Fraction {
    let v = this.#factor();
    for (let tk = this.tokens[this.#at]; tk?.t === "op" && (tk.op === "*" || tk.op === "/"); tk = this.tokens[this.#at]) {
      this.#at++;
      const r = this.#factor();
      if (tk.op === "/" && r.n === 0n) throw new ExpressionError("The formula divides by zero.");
      v = tk.op === "*" ? mul(v, r) : mul(v, { n: r.d, d: r.n });
    }
    return v;
  }

  #factor(): Fraction {
    const v = this.#primary();
    if (this.tokens[this.#at]?.t === "%") {
      this.#at++;
      return mul(v, { n: 1n, d: 100n });
    }
    return v;
  }

  #primary(): Fraction {
    const tk = this.tokens[this.#at];
    if (tk === undefined) throw new ExpressionError("The formula ends too early.");
    if (tk.t === "num") {
      this.#at++;
      return tk.value;
    }
    if (tk.t === "(") {
      const [v, ...more] = this.#bracketed();
      if (more.length > 0) throw new ExpressionError(COMMA_OUTSIDE);
      return v as Fraction;
    }
    if (tk.t === "fn") {
      this.#at++;
      if (this.tokens[this.#at]?.t !== "(") throw new ExpressionError(`${tk.fn} takes its numbers in brackets, for example ${tk.fn}(0.1, 0.25).`);
      const args = this.#bracketed();
      if (args.length < 2) throw new ExpressionError(`${tk.fn}( ) needs at least two numbers, for example ${tk.fn}(0.1, 0.25).`);
      const min = tk.fn === "min";
      return args.reduce((a, b) => (less(a, b) === min ? a : b));
    }
    if (tk.t === "op" && tk.op === "-") throw new ExpressionError("Amounts cannot be negative.");
    throw new ExpressionError("A number is missing in the formula.");
  }

  /** "(" expr ("," expr)* ")": the values inside one pair of brackets. */
  #bracketed(): Fraction[] {
    if (++this.#depth > MAX_DEPTH) throw new ExpressionError("The formula has too many brackets inside each other.");
    this.#at++;
    const values = [this.#expr()];
    while (this.tokens[this.#at]?.t === ",") {
      this.#at++;
      values.push(this.#expr());
    }
    if (this.tokens[this.#at]?.t !== ")") throw new ExpressionError("A bracket is not closed.");
    this.#at++;
    this.#depth--;
    return values;
  }
}

const COMMA_OUTSIDE = "A comma separates the numbers of min( ) or max( ) only. Write numbers with a dot as the decimal point.";

function toFraction(plain: string): Fraction {
  const [int = "", frac = ""] = plain.split(".");
  return reduce({ n: BigInt(`${int || "0"}${frac}`), d: 10n ** BigInt(frac.length) });
}

function add(a: Fraction, b: Fraction): Fraction {
  return reduce({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
}

function mul(a: Fraction, b: Fraction): Fraction {
  const v = { n: a.n * b.n, d: a.d * b.d };
  return reduce(v.d < 0n ? { n: -v.n, d: -v.d } : v);
}

/** a < b; denominators are always positive. */
function less(a: Fraction, b: Fraction): boolean {
  return a.n * b.d < b.n * a.d;
}

function reduce(f: Fraction): Fraction {
  const g = gcd(f.n < 0n ? -f.n : f.n, f.d);
  return g > 1n ? { n: f.n / g, d: f.d / g } : f;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a === 0n ? 1n : a;
}

function fixedToDecimal(scaled: bigint, decimals: number): string {
  const s = scaled.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

function canonical(plain: string): string {
  const [int = "", frac = ""] = plain.split(".");
  const i = int.replace(/^0+(?=\d)/, "") || "0";
  const f = frac.replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}

function show(tokens: readonly Token[]): string {
  return tokens
    .map((tk) => (tk.t === "num" ? tk.text : tk.t === "op" ? ` ${SHOW[tk.op]} ` : tk.t === "fn" ? tk.fn : tk.t === "," ? ", " : tk.t))
    .join("")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim();
}

function wordAt(src: string, i: number): string {
  return /^[A-Za-z]+/.exec(src.slice(i))?.[0] ?? "";
}

function fail(message: string): AmountExpressionResult {
  return { ok: false, message };
}
