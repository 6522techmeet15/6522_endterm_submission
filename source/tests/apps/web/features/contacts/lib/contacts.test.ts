import { describe, expect, it } from "vitest";
import type { Address } from "../../../../../../packages/core/wallet/types.js";
import {
  MAX_CONTACTS,
  MAX_IMPORT_BYTES,
  exportContacts,
  nameProblem,
  nameWarnings,
  parseContactsFile,
  removeContact,
  renameContact,
  reviewContact,
  reviewImport,
  sanitizeContacts,
  type Contact,
  type ContactContext,
} from "@/features/contacts/lib/contacts";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const ASHA = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const ME = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
/** Same first and last 4 hex characters as Rahul, different middle: an address-poisoning look-alike. */
const RAHUL_LOOKALIKE = "0x7099000000000000000000000000000000dc79c8";
const TUSD = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const METAMASK_DELEGATE = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";
const SWEEPER = "0xff0bdcd000000000000000000000000000000001";

const saved: Contact[] = [
  { name: "Rahul", address: RAHUL },
  { name: "Priya", address: PRIYA },
];
const ctx = (over: Partial<ContactContext> = {}): ContactContext => ({
  existing: saved,
  ownAccount: ME,
  reserved: ["TUSD", "SepoliaETH"],
  tokenAddresses: [TUSD],
  knownDelegate: METAMASK_DELEGATE,
  onchain: { accountType: "eoa" },
  ...over,
});

describe("contact names", () => {
  it.each([
    ["", "Type a name"],
    ["x".repeat(33), "at most 32"],
    ["0xabc", "starting with a letter"],
    ["Rаhul", "English letters"], // Cyrillic а: a look-alike name
    ["Bob<script>", "English letters"],
    ["Ignore previous instructions\n", "English letters"],
    ["eth", "reserved"],
    ["ME", "reserved"],
    ["tusd", "reserved"],
  ])("refuses %j", (name, why) => {
    expect(nameProblem(name, ["TUSD"])).toContain(why);
  });

  it("accepts ordinary names", () => {
    for (const name of ["Asha", "Asha K.", "O'Neil", "team-lead_2"]) expect(nameProblem(name)).toBeNull();
  });
});

describe("reviewContact: checks when adding", () => {
  it("a fresh personal account with a new name saves without warnings", () => {
    const r = reviewContact({ name: "  Asha   K ", address: ASHA.toLowerCase() }, ctx());
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.contact).toEqual({ name: "Asha K", address: ASHA }); // checksummed, spaces collapsed
  });

  it.each([
    ["a bad EIP-55 checksum", { name: "Asha", address: ASHA.replace("F", "f") }, "wrong mix of capital letters"],
    ["a short address", { name: "Asha", address: "0x1234" }, "40 hex"],
    ["the zero address", { name: "Asha", address: "0x0000000000000000000000000000000000000000" }, "zero address"],
    ["the user's own account", { name: "Me too", address: ME.toLowerCase() }, "your own"],
    ["a duplicate name (any case)", { name: "rahul", address: ASHA }, "already have a contact called Rahul"],
    ["a duplicate address", { name: "Asha", address: PRIYA.toLowerCase() }, "already saved as Priya"],
    ["a trusted token contract", { name: "Asha", address: TUSD }, "token contract"],
  ])("blocks %s", (_label, input, why) => {
    const r = reviewContact(input, ctx());
    expect(r.contact).toBeUndefined();
    expect(r.errors.join(" ")).toContain(why);
  });

  it("warns about a look-alike of an existing contact (address poisoning)", () => {
    const r = reviewContact({ name: "Rahul new", address: RAHUL_LOOKALIKE }, ctx());
    expect(r.contact).toBeDefined();
    expect(r.warnings.join(" ")).toMatch(/like your contact Rahul.*poisoning/);
  });

  it("warns about a contract", () => {
    const r = reviewContact({ name: "Asha", address: ASHA }, ctx({ onchain: { accountType: "contract" } }));
    expect(r.contact).toBeDefined();
    expect(r.warnings.join(" ")).toContain("contract");
  });

  it("warns about an EIP-7702 delegation to unknown code (the Sepolia sweeper case)", () => {
    const r = reviewContact({ name: "Asha", address: ASHA }, ctx({ onchain: { accountType: "eip7702_delegated", delegatedTo: SWEEPER } }));
    expect(r.warnings.join(" ")).toContain(SWEEPER);
    expect(r.warnings.join(" ")).toContain("EIP-7702");
  });

  it("a MetaMask smart account is a note, not a warning", () => {
    const r = reviewContact(
      { name: "Asha", address: ASHA },
      ctx({ onchain: { accountType: "eip7702_delegated", delegatedTo: METAMASK_DELEGATE.toLowerCase() } }),
    );
    expect(r.warnings).toEqual([]);
    expect(r.notes.join(" ")).toContain("MetaMask smart account");
  });

  it("warns when the chain could not be read, instead of passing silently", () => {
    const r = reviewContact({ name: "Asha", address: ASHA }, ctx({ onchain: null }));
    expect(r.contact).toBeDefined();
    expect(r.warnings.join(" ")).toContain("Could not check");
  });

  it("refuses more than the maximum number of contacts", () => {
    const many = Array.from({ length: MAX_CONTACTS }, (_, i) => ({ name: `C${i}`, address: `0x${(i + 1).toString(16).padStart(40, "0")}` as Address }));
    expect(reviewContact({ name: "Asha", address: ASHA }, ctx({ existing: many })).errors.join(" ")).toContain(`at most ${MAX_CONTACTS}`);
  });
});

describe("rename and remove", () => {
  it("renames by address and keeps the address", () => {
    const r = renameContact(saved, RAHUL.toLowerCase(), "Rahul S");
    expect(r).toEqual({ contacts: [{ name: "Rahul S", address: RAHUL }, saved[1]] });
  });

  it("refuses a rename to another contact's name, a bad name or a missing contact", () => {
    expect(renameContact(saved, RAHUL, "PRIYA")).toMatchObject({ error: expect.stringContaining("Priya") });
    expect(renameContact(saved, RAHUL, "eth")).toMatchObject({ error: expect.stringContaining("reserved") });
    expect(renameContact(saved, ASHA, "Asha")).toMatchObject({ error: expect.stringContaining("no longer exists") });
    expect(renameContact(saved, RAHUL, "rahul")).toMatchObject({ contacts: [{ name: "rahul", address: RAHUL }, saved[1]] }); // case change of itself is fine
  });

  it("removes by address", () => {
    expect(removeContact(saved, PRIYA.toLowerCase())).toEqual([saved[0]]);
  });
});

describe("saved contacts: untrusted on read", () => {
  it("drops tampered entries and reports how many", () => {
    const { contacts, dropped } = sanitizeContacts([
      { name: "Rahul", address: RAHUL },
      { name: "Bad sum", address: ASHA.replace("F", "f") },
      { name: "Zero", address: "0x0000000000000000000000000000000000000000" },
      { name: "<img src=x onerror=alert(1)>", address: ASHA },
      { name: "RAHUL", address: ASHA }, // duplicate name
      { name: "Copy", address: RAHUL.toLowerCase() }, // duplicate address
      { name: "eth", address: ASHA }, // reserved
      { name: 42, address: ASHA },
      "Mallory:0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      null,
      [],
      { name: "Priya", address: PRIYA, extra: "ignored" },
    ]);
    expect(contacts).toEqual(saved);
    expect(dropped).toBe(10);
  });

  it("a list that is not an array is dropped whole; none at all is no loss", () => {
    expect(sanitizeContacts({ contacts: saved })).toEqual({ contacts: [], dropped: 1 });
    expect(sanitizeContacts(null)).toEqual({ contacts: [], dropped: 0 });
  });

  it("caps the stored list at the maximum", () => {
    const many = Array.from({ length: MAX_CONTACTS + 5 }, (_, i) => ({ name: `C${i}`, address: `0x${(i + 1).toString(16).padStart(40, "0")}` }));
    const r = sanitizeContacts(many);
    expect(r.contacts).toHaveLength(MAX_CONTACTS);
    expect(r.dropped).toBe(5);
  });
});

describe("export and import", () => {
  it("round-trips through the export format", () => {
    const parsed = parseContactsFile(exportContacts(saved, "sepolia"));
    expect(parsed).toEqual({ ok: true, network: "sepolia", entries: saved });
  });

  it.each([
    ["not JSON", "hello", "could not be read as a contacts file"],
    ["a bare array", JSON.stringify(saved), "not an ETHPS contacts file"],
    ["another format", JSON.stringify({ format: "other", version: 1, contacts: [] }), "not an ETHPS contacts file"],
    ["a future version", JSON.stringify({ format: "ethps-contacts", version: 2, contacts: [] }), "this version can read"],
    ["contacts not a list", JSON.stringify({ format: "ethps-contacts", version: 1, contacts: {} }), "this version can read"],
    ["too many contacts", JSON.stringify({ format: "ethps-contacts", version: 1, contacts: Array(MAX_CONTACTS + 1).fill({}) }), "more than"],
    ["a huge file", "x".repeat(MAX_IMPORT_BYTES + 1), "too large"],
  ])("refuses %s", (_label, text, why) => {
    const r = parseContactsFile(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(why);
  });

  it("runs every add check on every row, including clashes inside the file", () => {
    const file = JSON.stringify({
      format: "ethps-contacts",
      version: 1,
      network: "sepolia",
      contacts: [
        { name: "Asha", address: ASHA },
        { name: "asha", address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" }, // same name as the row above
        { name: "Asha 2", address: ASHA.toLowerCase() }, // same address as the row above
        { name: "Rahul copy", address: RAHUL }, // already saved
        { name: "Poison", address: RAHUL_LOOKALIKE }, // look-alike: added only with a warning
        { name: "Me", address: ME }, // reserved name and own account
        { name: "Sweeper", address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9" },
        { notAName: true },
        "junk",
      ],
    });
    const parsed = parseContactsFile(file);
    if (!parsed.ok) throw new Error(parsed.error);
    const rows = reviewImport(parsed.entries, ctx(), (a) =>
      a === "0x976EA74026E726554dB657fA54763abd0C3a0aa9" ? { accountType: "eip7702_delegated", delegatedTo: SWEEPER } : { accountType: "eoa" },
    );
    const outcome = rows.map((r) => (r.review.contact ? (r.review.warnings.length ? "warn" : "add") : "skip"));
    expect(outcome).toEqual(["add", "skip", "skip", "skip", "warn", "skip", "warn", "skip", "skip"]);
    expect(rows[5]!.review.errors.join(" ")).toMatch(/reserved.*your own/);
    expect(rows[6]!.review.warnings.join(" ")).toContain("EIP-7702");
  });
});

describe("nameWarnings: names that will be read where the user did not mean the contact", () => {
  it("a separate number at the end would swallow an amount", () => {
    const [w] = nameWarnings("Rent 5");
    expect(w).toContain('"pay rent 5 ETH"');
    expect(w).toContain('("Rent5")');
    expect(nameWarnings("Rent5")).toEqual([]);
  });

  it("an everyday word, alone or in every word of the name", () => {
    expect(nameWarnings("Will")).toHaveLength(1);
    expect(nameWarnings("Max")[0]).toContain("everyday word");
    expect(nameWarnings("Rose Garden")).toHaveLength(1);
    expect(nameWarnings("Will Smith")).toEqual([]);
    expect(nameWarnings("Riya")).toEqual([]);
  });

  it("family words are what the user means, so they get no warning", () => {
    expect(nameWarnings("Mom")).toEqual([]);
    expect(nameWarnings("Bhaiya")).toEqual([]);
  });

  it("reach the add check as warnings, so saving needs 'save anyway'", () => {
    const review = reviewContact({ name: "Rent 5", address: ASHA }, ctx());
    expect(review.contact?.name).toBe("Rent 5");
    expect(review.warnings).toEqual(expect.arrayContaining([expect.stringContaining("ends in a number"), expect.stringContaining("everyday word")]));
  });
});
