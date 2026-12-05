import { describe, expect, it } from "vitest";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ACME = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

const book = new AddressBook([
  { name: "Rahul", address: RAHUL },
  { name: "Priya", address: PRIYA },
  { name: "Acme Hosting", address: ACME },
]);
const names = (text: string) => book.mentionedIn(text).map((c) => c.name);

describe("AddressBook.mentionedIn", () => {
  it("finds contacts named as whole words, any case, possessives included", () => {
    expect(names("pay Rahul 0.1 ETH")).toEqual(["Rahul"]);
    expect(names("clear RAHUL's invoice")).toEqual(["Rahul"]);
    expect(names("pay rahul, then priya")).toEqual(["Rahul", "Priya"]);
  });

  it("matches multi-word names with any spacing", () => {
    expect(names("pay the acme   hosting invoice")).toEqual(["Acme Hosting"]);
    expect(names("pay the Acme invoice")).toEqual([]); // only the full saved name counts
  });

  it("never matches inside another word", () => {
    expect(names("Rahulx and xPriya and priyanka")).toEqual([]);
  });

  it("returns nothing for an empty message", () => {
    expect(names("")).toEqual([]);
  });
});

describe("AddressBook.resolve", () => {
  it("matches a name regardless of case and spacing, and returns it as the user saved it", () => {
    const book = new AddressBook([{ name: "Rahul Sharma", address: RAHUL }]);
    expect(book.resolve("  rahul   SHARMA ")).toMatchObject({ status: "resolved", address: RAHUL, name: "Rahul Sharma" });
  });

  it("still refuses unknown and ambiguous names", () => {
    const book = new AddressBook([
      { name: "Sam", address: RAHUL },
      { name: "sam", address: PRIYA },
    ]);
    expect(book.resolve("Priya")).toMatchObject({ status: "unknown_name" });
    expect(book.resolve("SAM")).toMatchObject({ status: "ambiguous_name" });
  });
});

describe("AddressBook.replace", () => {
  const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

  it("swaps the contacts in place, so every holder of the instance sees the change", () => {
    const book = new AddressBook([{ name: "Rahul", address: RAHUL }]);
    book.replace([{ name: "Priya", address: PRIYA }]);
    expect(book.resolve("Rahul")).toMatchObject({ status: "unknown_name" });
    expect(book.resolve("priya")).toMatchObject({ status: "resolved", address: PRIYA });
    expect(book.contains(RAHUL)).toBe(false);
    expect(book.entries()).toEqual([{ name: "Priya", address: PRIYA }]);
  });

  it("an invalid entry throws and leaves the previous contacts unchanged", () => {
    const book = new AddressBook([{ name: "Rahul", address: RAHUL }]);
    expect(() => book.replace([{ name: "Priya", address: PRIYA }, { name: "Bad", address: "0x1234" }])).toThrow();
    expect(() => book.replace([{ name: "  ", address: PRIYA }])).toThrow(/empty/);
    expect(book.entries()).toEqual([{ name: "Rahul", address: RAHUL }]);
    expect(book.contains(PRIYA)).toBe(false);
  });
});

describe("AddressBook.suggest", () => {
  const book = new AddressBook([
    { name: "My Account 6", address: RAHUL },
    { name: "Account 16", address: PRIYA },
    { name: "Rahul Sharma", address: ACME },
    { name: "Priya", address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" },
    { name: "Ali", address: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc" },
    { name: "McDonald", address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9" },
  ]);

  it.each([
    ["account 6", "My Account 6"], // a word of the name left out
    ["acount 6", "My Account 6"], // a missing letter
    ["my acount6", "My Account 6"], // digits run into the word
    ["rahlu", "Rahul Sharma"], // two letters swapped
    ["raul sharma", "Rahul Sharma"],
    ["rahull", "Rahul Sharma"], // a doubled letter
    ["sharma rahul", "Rahul Sharma"], // words in another order
    ["rahulsharma", "Rahul Sharma"], // words run together
    ["rahul's", "Rahul Sharma"],
    ["preya", "Priya"], // a wrong letter
    ["prya", "Priya"],
    ["Prīya", "Priya"], // accents ignored
    ["mc donald", "McDonald"], // a name split apart
  ])("%s suggests %s", (query, name) => {
    expect(book.suggest(query)[0]).toBe(name);
  });

  it("never treats a different number as a typo", () => {
    expect(book.suggest("account 6")).not.toContain("Account 16");
    expect(book.suggest("account 8")).toEqual([]);
    expect(book.suggest("account 16")).toEqual(["Account 16"]);
  });

  it("allows no typos in very short words and suggests nothing that is not close", () => {
    expect(book.suggest("al")).toEqual([]);
    expect(book.suggest("bob")).toEqual([]);
    expect(book.suggest("pay the plumber")).toEqual([]);
    expect(book.suggest("   ")).toEqual([]);
  });

  it("ranks the closest first, offers each name once and at most three", () => {
    const twins = new AddressBook([
      { name: "Rahul Verma", address: RAHUL },
      { name: "Rahul", address: PRIYA },
      { name: "Rahul Sharma", address: ACME },
      { name: "Rahul Gupta", address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" },
    ]);
    expect(twins.suggest("rahl")).toEqual(["Rahul", "Rahul Verma", "Rahul Sharma"]);
  });
});
