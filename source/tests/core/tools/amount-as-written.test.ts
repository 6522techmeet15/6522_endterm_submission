import { describe, expect, it } from "vitest";
import { amountAsWritten } from "../../../packages/core/tools/amount-as-written.js";

describe("an amount as the user wrote it (#554)", () => {
  const read = (amount: string, extra: Record<string, unknown> = {}) => amountAsWritten({ recipient: "Ben", amount, ...extra });

  it("reads the unit into the fields the checks take", () => {
    expect(read("5 USDC")).toEqual({ recipient: "Ben", token: "USDC", amount: "5" });
    expect(read("0.01 ETH")).toEqual({ recipient: "Ben", token: "ETH", amount: "0.01" });
    expect(read("0.02 ether")).toEqual({ recipient: "Ben", token: "ETH", amount: "0.02" });
    expect(read("0.01ETH")).toEqual({ recipient: "Ben", token: "ETH", amount: "0.01" });
    for (const usd of ["$20", "$ 20", "20 USD", "20 dollars", "20 bucks", "$20 USD"]) expect(read(usd), usd).toEqual({ recipient: "Ben", amountUsd: "20" });
    // A comma or a fraction stays for the checks, which ask or work it out.
    expect(read("0,005 eth")).toEqual({ recipient: "Ben", token: "ETH", amount: "0,005" });
    expect(read("1/1000 ETH")).toEqual({ recipient: "Ben", token: "ETH", amount: "1/1000" });
  });

  it("never pays another currency: no amount, so the page asks for it in dollars or ETH, or the rate", () => {
    for (const other of ["100 INR", "₹100", "€20", "20 euros", "500 rupees"]) expect(read(other), other).toEqual({ recipient: "Ben" });
  });

  // #551: "1.06 US dollars", picked on a card, was refused by the server and the turn was blocked.
  it("reads a qualified currency as one unit: US dollars as dollars, any other as another currency", () => {
    for (const usd of ["1.06 US dollars", "1.06 us dollar", "1.06 U.S. dollars", "1.06 United States dollars", "1.06 American dollars", "$1.06 US dollars"]) {
      expect(read(usd), usd).toEqual({ recipient: "Ben", amountUsd: "1.06" });
    }
    for (const other of ["100 Canadian dollars", "100 HK dollars", "100 Hong Kong dollars", "100 Indian rupees", "100 Japanese yen"]) {
      expect(read(other), other).toEqual({ recipient: "Ben" });
    }
    expect(read("5 wrapped ETH")).toEqual({ recipient: "Ben", amount: "5 wrapped ETH" }); // not a currency: for the checks
  });

  it("asks how much when there is no number; with wholeBalance the unit names the asset", () => {
    expect(read("some ETH")).toEqual({ recipient: "Ben" });
    expect(read("USDC", { wholeBalance: true })).toEqual({ recipient: "Ben", wholeBalance: true, token: "USDC" });
    expect(read("all my ether", { wholeBalance: true })).toEqual({ recipient: "Ben", wholeBalance: true, token: "ETH" });
  });

  it("leaves a bare number, the earlier fields, a second unit and another token as they are", () => {
    expect(read("0.01")).toEqual({ recipient: "Ben", amount: "0.01" });
    expect(amountAsWritten({ recipient: "Ben", amountEth: "0.01" })).toEqual({ recipient: "Ben", amountEth: "0.01" });
    expect(amountAsWritten({ recipient: "Ben", token: "USDC", amount: "5" })).toEqual({ recipient: "Ben", token: "USDC", amount: "5" });
    expect(read("5 USDC", { token: "usdc" })).toEqual({ recipient: "Ben", token: "usdc", amount: "5" }); // a card's answer
    expect(read("5 USDC", { token: "DAI" })).toEqual({ recipient: "Ben", amount: "5 USDC", token: "DAI" });
    expect(read("$20 EUR")).toEqual({ recipient: "Ben", amount: "$20 EUR" });
    expect(read("1e18")).toEqual({ recipient: "Ben", amount: "1e18" });
  });
});

describe("an amount in the recipient's place (#554)", () => {
  it("is read as the amount, and the recipient is left out for the page to ask", () => {
    expect(amountAsWritten({ recipient: "15 DAI" })).toEqual({ token: "DAI", amount: "15" });
    expect(amountAsWritten({ recipient: "$20" })).toEqual({ amountUsd: "20" });
    for (const name of ["Ben", "alice.eth", "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", "15"]) expect(amountAsWritten({ recipient: name }), name).toEqual({ recipient: name });
    // Not when an amount is given: then the recipient stands as written.
    expect(amountAsWritten({ recipient: "15 DAI", amount: "15 DAI" })).toEqual({ recipient: "15 DAI", token: "DAI", amount: "15" });
  });
});

it("leaves out \"wholeBalance\": false, which says nothing (#554)", () => {
  expect(amountAsWritten({ recipient: "Ben", amount: "0.001 ETH", wholeBalance: false })).toEqual({ recipient: "Ben", token: "ETH", amount: "0.001" });
  expect(amountAsWritten({ recipient: "Ben", amount: "USDC", wholeBalance: true })).toEqual({ recipient: "Ben", wholeBalance: true, token: "USDC" });
});
