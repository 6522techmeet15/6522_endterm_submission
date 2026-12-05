import { describe, expect, it } from "vitest";
import { decimalsFor, evaluateAmountExpression } from "../../../packages/core/tools/amount-expression.js";

const value = (e: string) => {
  const r = evaluateAmountExpression(e);
  if (!r.ok) throw new Error(r.message);
  return r;
};
const error = (e: unknown) => {
  const r = evaluateAmountExpression(e);
  if (r.ok) throw new Error(`expected an error for ${String(e)}, got ${r.value}`);
  return r.message;
};

describe("compute_amount formulas", () => {
  it("works out the usual requests exactly", () => {
    expect(value("0.0003 * 10").value).toBe("0.003");
    expect(value("0.02 / 4").value).toBe("0.005");
    expect(value("0.02 / 2").value).toBe("0.01");
    expect(value("0.1 + 0.2").value).toBe("0.3"); // no floating point
    expect(value("(1.5 - 0.2) / 4").value).toBe("0.325");
    expect(value("2 * 15%").value).toBe("0.3");
    expect(value("1,250.5 × 2").value).toBe("2501");
    expect(value("3 ÷ 4").value).toBe("0.75");
  });

  it("follows precedence and brackets", () => {
    expect(value("1 + 2 * 3").value).toBe("7");
    expect(value("(1 + 2) * 3").value).toBe("9");
    expect(value("10 - 2 - 3").value).toBe("5");
    expect(value("8 / 2 / 2").value).toBe("2");
  });

  it("cuts a result with more than 18 decimals, never rounding up, and says so", () => {
    const r = value("1 / 3");
    expect(r.value).toBe("0.333333333333333333");
    expect(r.exact).toBe(false);
    expect(value("2 / 3").value).toBe("0.666666666666666666");
    expect(value("1 / 4").exact).toBe(true);
  });

  it("cuts to whole cents for an amountUsd (#551), never rounding up", () => {
    const usd = (e: string) => evaluateAmountExpression(e, decimalsFor("amountUsd"));
    expect(usd("100 / 95")).toMatchObject({ ok: true, value: "1.05", exact: false });
    expect(usd("20 / 3")).toMatchObject({ value: "6.66", exact: false });
    expect(usd("30 / 2")).toMatchObject({ value: "15", exact: true });
    expect(usd("1 / 1000")).toMatchObject({ ok: false, message: "The result is smaller than one cent." });
    // Any other field, or none, keeps ETH's 18 decimals.
    for (const field of [undefined, "amountEth", "amount", "nonsense"]) expect(evaluateAmountExpression("100 / 95", decimalsFor(field))).toMatchObject({ value: "1.052631578947368421" });
  });

  it("reads a unit next to a number, the same one throughout", () => {
    const r = value("0.0003 ETH * 10");
    expect(r.value).toBe("0.003");
    expect(r.unit).toBe("ETH");
    expect(value("0.5eth * 2").unit).toBe("ETH");
    expect(error("0.5 ETH + 1 USDC")).toMatch(/mixes units/);
  });

  it("gives the formula as code read it, and its numbers", () => {
    const r = value("0.0003*10");
    expect(r.text).toBe("0.0003 × 10");
    expect(r.operands).toEqual(["0.0003", "10"]);
    expect(value("(0.020 - 0.005) / 3").text).toBe("(0.02 − 0.005) ÷ 3");
  });

  it("refuses anything that is not a positive amount from numbers and + - * / ( ) %", () => {
    expect(error("")).toMatch(/formula/);
    expect(error(42)).toMatch(/formula/);
    expect(error("half of 0.02")).toMatch(/word/);
    expect(error("<AMT_1> / 2")).toMatch(/not allowed/); // a placeholder the server did not put back
    expect(error("$10 / 2")).toMatch(/not allowed/);
    expect(error("0.02 ^ 2")).toMatch(/not allowed/);
    expect(error("1 / 0")).toMatch(/divides by zero/);
    expect(error("1 - 1")).toMatch(/zero or less/);
    expect(error("1 - 2")).toMatch(/zero or less/);
    expect(error("-1 * 2")).toMatch(/negative/);
    expect(error("(1 + 2")).toMatch(/not closed/);
    expect(error("1 +")).toMatch(/ends too early/);
    expect(error("1 2")).toMatch(/extra/);
    expect(error("0,055 * 2")).toMatch(/not a number/);
    expect(error("1.2.3 * 2")).toMatch(/not a number/);
    expect(error("1e18 / 2")).toMatch(/word/);
  });

  it("applies a percentage once: never 10%% or 10% then ÷ 100 (a live run did this with the earlier tool)", () => {
    expect(value("0.002 * 10%").value).toBe("0.0002");
    expect(value("0.002 * 10 / 100").value).toBe("0.0002"); // no % sign: dividing by 100 is the percentage
    expect(error("0.002 * 10%%")).toMatch(/written twice/);
    expect(error("0.002 * 10% / 100")).toMatch(/percentage twice/);
    expect(error("0.002 * 10% * 0.01")).toMatch(/percentage twice/);
    expect(error("(0.002 * 10%) ÷ 100")).toMatch(/percentage twice/);
    expect(value("0.002 * 10% + 1 / 100%").value).toBe("1.0002"); // ÷ 100% is a percentage, not the extra step
  });

  it("reads an amount the server put back in words, exactly; a misspelt one is refused", () => {
    const r = value("twenty / 2");
    expect(r.value).toBe("10");
    expect(r.operands).toEqual(["20", "2"]);
    expect(r.text).toBe("20 ÷ 2");
    expect(value("two hundred and fifty eth * 10%").value).toBe("25");
    expect(value("(twenty-five - 5) / 4").value).toBe("5");
    expect(error("twnety / 2")).toMatch(/digits/);
    expect(error("five four / 2")).toMatch(/digits/);
  });

  it("refuses words after a number that change its value, instead of dropping them", () => {
    expect(error("0.02 * 10 percent")).toMatch(/changes the number/);
    expect(error("2k / 2")).toMatch(/changes the number/);
    expect(error("5 gwei * 2")).toMatch(/changes the number/);
    expect(error("0.02 times 3")).toMatch(/changes the number/);
    expect(error("0.5 x 2")).toMatch(/changes the number/);
    expect(error("1 thousand / 4")).toMatch(/changes the number/);
  });

  it("compares with min and max: the smaller or larger of 2 to 8 values, exactly", () => {
    expect(value("min(0.1, 0.25)").value).toBe("0.1");
    expect(value("max(0.1, 0.25)").value).toBe("0.25");
    expect(value("MIN(0.3, 0.1 + 0.2)").value).toBe("0.3"); // equal, with no floating point
    expect(value("max(0.01, 0.0099999999999999999, 0.002)").value).toBe("0.01");
    expect(value("min(0.1, 0.5 / 2) * 2").value).toBe("0.2");
    expect(value("max(min(1, 2), 0.5)").value).toBe("1");
    expect(value("min(1 / 3, 1)").value).toBe("0.333333333333333333");
    expect(value("min(1 / 3, 1)").exact).toBe(false);
    expect(value("max(1, 2, 3, 4, 5, 6, 7, 8)").value).toBe("8");
    expect(value("min(1,250.5, 2000)").value).toBe("1250.5"); // thousands, then a comma with a space
    expect(value("max(0.5 ETH, 0.25 ETH)").unit).toBe("ETH");
  });

  it("shows min and max on the card as written, numbers in order", () => {
    const r = value("min (0.100, 0.25) * 2");
    expect(r.text).toBe("min(0.1, 0.25) × 2");
    expect(r.operands).toEqual(["0.1", "0.25", "2"]);
    expect(value("max(twenty, 15)").text).toBe("max(20, 15)");
  });

  it("reads a comma with no space after a number that has its decimal point", () => {
    // How min(<AMT_1>,<AMT_2>) reads once the chat server puts the user's values back.
    expect(value("min(0.05,0.1)").value).toBe("0.05");
  });

  it("refuses min and max written wrong, and a comma anywhere else", () => {
    expect(error("min(0.1)")).toMatch(/at least two/);
    expect(error("max 0.1, 0.2")).toMatch(/in brackets/);
    expect(error("min(0.1, 0.2")).toMatch(/not closed/);
    expect(error("min(0.1, )")).toMatch(/missing/);
    expect(error("max(1, 2, 3, 4, 5, 6, 7, 8, 9)")).toMatch(/more than 8 numbers/);
    expect(error("min(0,5, 0.2)")).toMatch(/not a number/); // a decimal comma is never two numbers
    expect(error("min(5,0.2)")).toMatch(/space after each comma/); // "5,0" may be a decimal comma
    expect(error("0.1, 0.2")).toMatch(/comma separates/);
    expect(error("(0.1, 0.2) * 2")).toMatch(/comma separates/);
    expect(error("minimum(0.1, 0.2)")).toMatch(/word/);
    expect(error("min(0.1 - 0.2, 0.05)")).toMatch(/zero or less/);
    expect(error("min(0.5 ETH, 1 USDC)")).toMatch(/mixes units/);
  });

  it("has limits: length, numbers, brackets, digits and the smallest unit", () => {
    expect(error(`1${" + 1".repeat(60)}`)).toMatch(/longer than/);
    expect(error("1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1")).toMatch(/more than 8 numbers/);
    expect(error(`${"(".repeat(9)}1${")".repeat(9)}`)).toMatch(/too many brackets/);
    expect(error(`${"9".repeat(41)} * 1`)).toMatch(/too long/);
    expect(error("0.000000000000000001 / 2")).toMatch(/smallest amount/);
    expect(error(`${"min(".repeat(9)}1, 1${")".repeat(9)}`)).toMatch(/too many brackets/);
  });
});
