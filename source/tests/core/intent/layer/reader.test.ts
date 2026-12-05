import { describe, expect, it } from "vitest";
import { AddressBook } from "../../../../packages/core/permissions/address-book.js";
import type { GroundContext } from "../../../../packages/core/intent/layer.js";
import { buildLexicon } from "../../../../packages/core/intent/layer/lexicon.js";
import { readMessage, readNumber } from "../../../../packages/core/intent/layer/reader.js";
import { TEST_ENS } from "../../../helpers/mock-ens.js";

const ALICE = TEST_ENS.names["alice.eth"];
const CONTACT_ALICE = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const book = new AddressBook([
  { name: "Rahul", address: RAHUL },
  { name: "Priya", address: PRIYA },
]);
const lex = buildLexicon({ addressBook: book, configuredChainId: 31337 });

describe("numbers: read when there is one reading, never guessed", () => {
  it("reads thousands, Indian lakh groups and decimal commas", () => {
    for (const [raw, decimal] of [
      ["1,055", "1055"],
      ["12,500.5", "12500.5"],
      ["1,000,000", "1000000"],
      ["1,00,000", "100000"],
      ["12,34,567", "1234567"],
      ["0,5", "0.5"],
      ["1,25", "1.25"],
      ["0.055", "0.055"],
      [".05", "0.05"],
    ] as const) {
      expect(readNumber(raw), raw).toEqual({ kind: "value", decimal });
    }
  });

  it("lists every reading of a number with more than one, most likely first", () => {
    expect(readNumber("0,055")).toEqual({ kind: "unclear", raw: "0,055", options: ["0.055", "55"] });
    expect(readNumber("0,001")).toEqual({ kind: "unclear", raw: "0,001", options: ["0.001", "1"] });
    expect(readNumber("0,0005")).toEqual({ kind: "unclear", raw: "0,0005", options: ["0.0005", "5"] });
    expect(readNumber("1.055,5")).toEqual({ kind: "unclear", raw: "1.055,5", options: ["1055.5", "1.0555"] });
    expect(readNumber("1,0000")).toEqual({ kind: "unclear", raw: "1,0000", options: ["1", "10000"] });
  });

  it("does not read a dotted date or version as an amount", () => {
    expect(readNumber("12.11.2026")).toEqual({ kind: "ref" });
    expect(readMessage("send 0.1 ETH to Rahul on 12.11.2026", lex).frames.map((f) => f.amount?.decimal)).toEqual(["0.1"]);
  });

  it("keeps an unclear amount out of the values, on a frame of its own", () => {
    const r = readMessage("send 0,055 ETH to rahul", lex);
    expect(r.amounts).toEqual([]);
    expect(r.frames).toHaveLength(1);
    expect(r.frames[0]?.amount).toBeUndefined();
    expect(r.frames[0]?.unclearAmount?.options.map((o) => `${o.decimal} ${o.asset.kind}`)).toEqual(["0.055 eth", "55 eth"]);
  });
});

describe("reads a message as the user sees it", () => {
  const frame = (text: string, l = lex) => readMessage(text, l).frames.map((f) => [f.amount?.decimal, f.amount?.asset.kind, f.recipient?.address]);

  it("reads look-alike letters as Latin and fullwidth forms as plain (found in the app)", () => {
    const to = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
    const plain = frame(`Send 0.01 ETH to ${to}`);
    expect(plain).toEqual([["0.01", "eth", to.toLowerCase()]]);
    expect(frame(`Ѕend 0.01 ЕTH to ${to}`)).toEqual(plain); // Cyrillic Ѕ and Е
    expect(frame(`Send ０.０１ ETH\u200b to ${to}`)).toEqual(plain); // fullwidth digits, a zero-width space
  });
});

// #551: "US" after a number read as an unknown ticker, so "1.06 US dollars" was never US dollars.
describe("US dollars written with a qualifier", () => {
  const unit = (text: string) => readMessage(text, lex).amounts.map((a) => [a.decimal, a.asset.kind === "other" ? a.asset.word : a.asset.kind]);

  it("reads US, U.S., United States and American dollars as US dollars", () => {
    for (const text of ["1.06 US dollars", "1.06 us dollar", "1.06 U.S. dollars", "1.06 United States dollars", "1.06 American dollars"]) {
      expect(unit(text), text).toEqual([["1.06", "usd"]]);
    }
  });

  it("never reads another qualified dollar as US dollars", () => {
    for (const text of ["100 Canadian dollars", "100 HK dollars"]) expect(unit(text)[0]?.[1], text).not.toBe("usd");
  });
});

describe("a written amount ends at a space, never inside a word", () => {
  const unclearOf = (text: string) => {
    const r = readMessage(text, lex);
    return { amounts: r.amounts.map((a) => a.decimal), frames: r.frames.map((f) => ({ amount: f.amount?.decimal, unclear: f.unclearAmount && { raw: f.unclearAmount.raw, options: f.unclearAmount.options.map((o) => o.decimal) } })) };
  };

  it("one stray mark between digits is one unclear amount with two readings, never two numbers (found in the app)", () => {
    for (const [text, raw] of [
      ["send 0?005ETH to rahul", "0?005"],
      ["send 0?005 ETH to rahul", "0?005"],
      ["send 0;005 eth to rahul", "0;005"],
      ["send 0'005 ETH to rahul", "0'005"],
    ] as const) {
      expect(unclearOf(text), text).toEqual({ amounts: [], frames: [{ amount: undefined, unclear: { raw, options: ["0.005", "5"] } }] });
    }
  });

  it("letters, several marks or a range inside the amount: unclear with no reading at all", () => {
    for (const [text, raw] of [
      ["send 0ff0005 ETH to rahul", "0ff0005"],
      ["send 0?0?5 ETH to rahul", "0?0?5"],
      ["send 0.5;1 ETH to rahul", "0.5;1"],
      ["send 0.5-1 ETH to rahul", "0.5-1"],
    ] as const) {
      expect(unclearOf(text), text).toEqual({ amounts: [], frames: [{ amount: undefined, unclear: { raw, options: [] } }] });
    }
    // "1-2" has a date's shape, so it is a reference (no amount at all).
    expect(unclearOf("send 1-2 ETH to rahul").amounts).toEqual([]);
  });

  it("forms with one reading are read as before: glued units, exponents, scales, punctuation after the amount", () => {
    expect(unclearOf("send 0.005ETH to rahul").frames).toEqual([{ amount: "0.005", unclear: undefined }]);
    expect(unclearOf("send 0,5eth to rahul").frames).toEqual([{ amount: "0.5", unclear: undefined }]);
    expect(unclearOf("send 1e15wei to rahul").frames).toEqual([{ amount: "0.001", unclear: undefined }]);
    expect(unclearOf("send rahul 0.1 eth, then 0.2 eth to priya").frames.map((f) => f.amount)).toEqual(["0.1", "0.2"]);
    expect(unclearOf("can you send 0.05 ETH to rahul?").frames).toEqual([{ amount: "0.05", unclear: undefined }]);
  });

  it("a 0x word that is not a valid address is a reference, not an unclear amount", () => {
    expect(unclearOf("send 0.1 ETH to rahul, my last tx was 0x9f2c41aa").frames).toEqual([{ amount: "0.1", unclear: undefined }]);
  });
});

describe("vocabulary: ENS names and dotted names", () => {
  const ctx = (contacts: { name: string; address: string }[]): GroundContext => ({ addressBook: new AddressBook(contacts), configuredChainId: 31337 });
  const matches = (re: RegExp, text: string) => {
    re.lastIndex = 0;
    return [...text.matchAll(re)].map((m) => m[0]);
  };

  it("reads a looked-up name only as a whole name", () => {
    const lex = buildLexicon(ctx([]), new Map([["alice.eth", ALICE.toLowerCase()]]));
    const p = lex.contacts[0]!.pattern;
    expect(matches(p, "send to Alice.ETH.")).toEqual(["Alice.ETH"]);
    expect(matches(p, "(alice.eth)")).toEqual(["alice.eth"]);
    expect(matches(p, "pay.alice.eth")).toEqual([]);
    expect(matches(p, "alice.eth.example")).toEqual([]);
    expect(matches(p, "malice.eth")).toEqual([]);
  });

  it("never reads a contact's name inside a dotted name", () => {
    const lex = buildLexicon(ctx([{ name: "Alice", address: CONTACT_ALICE }]), new Map());
    const p = lex.contacts[0]!.pattern;
    expect(matches(p, "send 0.1 ETH to Alice.")).toEqual(["Alice"]);
    expect(matches(p, "send to alice.eth")).toEqual([]);
    expect(matches(p, "send to pay.alice")).toEqual([]);
  });

  it("lets a contact saved under the same name win", () => {
    const lex = buildLexicon(ctx([{ name: "alice.eth", address: CONTACT_ALICE }]), new Map([["alice.eth", ALICE.toLowerCase()]]));
    expect(lex.contacts.map((c) => c.address)).toEqual([CONTACT_ALICE.toLowerCase()]);
  });
});
