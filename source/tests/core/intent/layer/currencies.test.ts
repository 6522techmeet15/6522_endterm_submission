import { describe, expect, it } from "vitest";
import { isFiatWord } from "../../../../packages/core/intent/layer/currencies.js";
import { amountAsWritten } from "../../../../packages/core/tools/amount-as-written.js";

describe("money other than US dollars: one complete list (#554)", () => {
  it("knows ISO 4217 codes, names and signs, in any case", () => {
    for (const w of ["inr", "EUR", "aed", "SGD", "chf", "zar", "brl", "Rupees", "euros", "dirhams", "yuan", "pesos", "zloty", "€", "₹", "₩", "₺", "rs"]) expect(isFiatWord(w), w).toBe(true);
  });

  it("leaves out US dollars, crypto, and codes or names that are everyday words", () => {
    for (const w of ["usd", "dollars", "$", "eth", "usdc", "dai", "sol", "all", "top", "try", "cup", "mad", "pen", "bob", "ron", "real", "won", "sum", "to", "ben"]) expect(isFiatWord(w), w).toBe(false);
  });

  it("never pays an amount written in another currency: any currency, not a chosen few", () => {
    for (const a of ["250 AED", "₩50000", "30 francs", "75 SGD", "20€"]) expect(amountAsWritten({ recipient: "Kim", amount: a }), a).toEqual({ recipient: "Kim" });
    expect(amountAsWritten({ recipient: "Kim", amount: "42 USDC" })).toEqual({ recipient: "Kim", token: "USDC", amount: "42" });
  });
});
