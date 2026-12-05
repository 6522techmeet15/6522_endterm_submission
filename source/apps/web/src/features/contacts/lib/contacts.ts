/**
 * The user's contacts. Only the user's clicks change them; no agent tool can. Storage is untrusted on
 * every read: each entry is re-checked and anything malformed is dropped.
 */
import { wordlists, ZeroAddress } from "ethers";
import type { Address } from "#packages/core/wallet/index.js";
import { AddressBook, checksumOrNull, normalizeName } from "#packages/core/permissions/index.js";
import { RECORDS, PAGE } from "../../../lib/config.js";

export interface Contact {
  readonly name: string;
  readonly address: Address;
}

/** ethps.toml [contacts]: the same limits the chat server's contacts store uses. */
export const MAX_CONTACTS = PAGE["contacts.max_contacts"];
export const NAME_MAX_LENGTH = PAGE["contacts.max_name_length"];
/** Largest contacts file the page reads. A real one with 100 contacts is under 10 KB. */
export const MAX_IMPORT_BYTES = 64 * 1024;
export const EXPORT_FORMAT = "ethps-contacts";

/** ASCII only, so no look-alike letters from other scripts ("Rаhul" with a Cyrillic а). */
const NAME_PATTERN = new RegExp(RECORDS.contact.namePattern);
/** Words the page and the intent layer read as amounts or as the user, never as a contact (records.ts). */
const ALWAYS_RESERVED = RECORDS.contact.reservedNames;

export function cleanName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/** Why a name cannot be a contact name, or null if it can. `reserved` adds token labels and the like. */
export function nameProblem(name: string, reserved: readonly string[] = []): string | null {
  if (!name) return "Type a name.";
  if (name.length > NAME_MAX_LENGTH) return `Names can be at most ${NAME_MAX_LENGTH} characters.`;
  if (!NAME_PATTERN.test(name)) return "Use English letters, digits, spaces and . ' _ - only, starting with a letter.";
  const key = normalizeName(name);
  if ([...ALWAYS_RESERVED, ...reserved].some((r) => normalizeName(r) === key)) return `"${name}" is a currency or reserved word; pick another name.`;
  return null;
}

/** Words for family and friends: a contact called "Mom" is exactly what the user means by "mom". */
const RELATIONS = new Set(["mom", "mum", "mother", "dad", "father", "aunt", "uncle", "sister", "brother", "son", "daughter", "wife", "husband", "friend", "boss", "baby", "bro", "sis", "bhai", "bhaiya", "didi", "papa", "mummy", "nana", "nani", "dada", "dadi"]);
/** Everyday words that are also first names; the BIP-39 list (2048 common English words) covers most others. */
const NAME_LIKE_WORDS = new Set(["will", "may", "max", "bill", "mark", "june", "frank", "pat", "ray", "eve", "penny", "bank", "cab", "rent", "gas", "fee", "tip"]);
const isEverydayWord = (word: string) => !RELATIONS.has(word) && (NAME_LIKE_WORDS.has(word) || (wordlists.en?.getWordIndex(word) ?? -1) >= 0);

/**
 * Names that can be saved but will be found in messages where the user did not mean the contact: a contact's
 * name is matched as whole words wherever the user writes it, and a hosted model then reads it as that contact.
 */
export function nameWarnings(name: string): string[] {
  const out: string[] = [];
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const letters = words.filter((w) => /[a-z]/.test(w));
  if (/\s\d+([.,]\d+)?$/.test(name.trim()) && letters.length > 0) {
    out.push(`"${name}" ends in a number on its own, so in "pay ${letters.join(" ")} ${words.at(-1)} ETH" the number is read as part of the name, not the amount. Join it to the word ("${name.trim().replace(/\s+(?=\d+([.,]\d+)?$)/, "")}") or leave it out.`);
  }
  if (letters.length > 0 && letters.every(isEverydayWord)) {
    out.push(`"${name}" is also an everyday word, so a message that says "${letters.join(" ")}" may be read as this contact (the chat asks you when it is unsure). A fuller name, such as a first and last name, avoids this.`);
  }
  return out;
}

/* ---------------------------------------------------------------- storage */

/** Keeps only well-formed, unique contacts. Returns how many stored entries were dropped. */
export function sanitizeContacts(raw: unknown, reserved: readonly string[] = []): { contacts: Contact[]; dropped: number } {
  if (!Array.isArray(raw)) return { contacts: [], dropped: raw === undefined || raw === null ? 0 : 1 };
  const contacts: Contact[] = [];
  let dropped = 0;
  for (const item of raw) {
    const contact = readEntry(item, reserved);
    const clash =
      contact &&
      contacts.some((c) => normalizeName(c.name) === normalizeName(contact.name) || c.address.toLowerCase() === contact.address.toLowerCase());
    if (!contact || clash || contacts.length >= MAX_CONTACTS) dropped++;
    else contacts.push(contact);
  }
  return { contacts, dropped };
}

function readEntry(item: unknown, reserved: readonly string[]): Contact | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
  const { name, address } = item as Record<string, unknown>;
  if (typeof name !== "string" || typeof address !== "string" || name.length > 200 || address.length > 100) return null;
  const clean = cleanName(name);
  const checked = checksumOrNull(address.trim());
  if (nameProblem(clean, reserved) || !checked || checked === ZeroAddress) return null;
  return Object.freeze({ name: clean, address: checked });
}

/* ---------------------------------------------------------------- checks when adding */

/** What the chain says about an address, from the user's own RPC. Null when it could not be read. */
export interface OnchainFacts {
  readonly accountType: "eoa" | "contract" | "eip7702_delegated";
  readonly delegatedTo?: string;
}

export interface ContactContext {
  readonly existing: readonly Contact[];
  readonly ownAccount: string | null;
  /** Token labels and the network currency, which must not be contact names. */
  readonly reserved?: readonly string[];
  /** Trusted token contracts: never a person to pay. */
  readonly tokenAddresses?: readonly string[];
  /** MetaMask's pinned EIP-7702 delegate on this network: a MetaMask smart account is normal. */
  readonly knownDelegate?: string;
  /** Undefined: not checked yet. Null: tried and could not read it. */
  readonly onchain?: OnchainFacts | null | undefined;
}

export interface ContactReview {
  /** Set when there are no errors. Saving it still needs the user's confirm if `warnings` is not empty. */
  readonly contact?: Contact;
  /** Blocking: the contact cannot be saved. */
  readonly errors: readonly string[];
  /** Not blocking, but the user must confirm "save anyway". */
  readonly warnings: readonly string[];
  readonly notes: readonly string[];
}

/** Every check written by code; the model has no say. */
export function reviewContact(input: { readonly name: string; readonly address: string }, ctx: ContactContext): ContactReview {
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const name = cleanName(input.name);
  const nameIssue = nameProblem(name, ctx.reserved);
  if (nameIssue) errors.push(nameIssue);
  else {
    const same = ctx.existing.find((c) => normalizeName(c.name) === normalizeName(name));
    if (same) errors.push(`You already have a contact called ${same.name}. Choose a different name.`);
    else warnings.push(...nameWarnings(name));
  }

  const rawAddress = input.address.trim();
  const address = checksumOrNull(rawAddress);
  if (!address) {
    errors.push(
      /^0x[0-9a-fA-F]{40}$/.test(rawAddress)
        ? "The address has the wrong mix of capital letters, so it may be mistyped. Copy it again from the person you are paying."
        : "Type a full address: 0x followed by 40 hex characters.",
    );
  } else if (address === ZeroAddress) {
    errors.push("The zero address burns anything sent to it. Use the person's real address.");
  } else {
    const lower = address.toLowerCase();
    if (ctx.ownAccount && ctx.ownAccount.toLowerCase() === lower) errors.push("This is your own connected account, so it cannot be a contact. Use the other person's address.");
    const saved = ctx.existing.find((c) => c.address.toLowerCase() === lower);
    if (saved) errors.push(`This address is already saved as ${saved.name}. Use that contact instead.`);
    if (ctx.tokenAddresses?.some((t) => t.toLowerCase() === lower)) errors.push("This is a token contract, not a person. Tokens sent to it are lost. Use the person's own address.");

    const lookalikes = new AddressBook(ctx.existing).lookalikes(address);
    if (lookalikes.length) {
      warnings.push(
        `Starts and ends like your contact ${lookalikes.map((c) => c.name).join(", ")} but is a different address. Attackers make addresses like this (address poisoning). Compare every character.`,
      );
    }

    if (ctx.onchain === undefined) {
      // Not checked: the caller decides whether to check first.
    } else if (ctx.onchain === null) {
      warnings.push("Could not check this address on-chain (connect your wallet on the right network to check it).");
    } else if (ctx.onchain.accountType === "contract") {
      warnings.push("This is a contract, not a personal account. Funds sent to it may be impossible to get back.");
    } else if (ctx.onchain.accountType === "eip7702_delegated") {
      const delegate = ctx.onchain.delegatedTo ?? "unknown code";
      if (ctx.knownDelegate && delegate.toLowerCase() === ctx.knownDelegate.toLowerCase()) {
        notes.push("This is a MetaMask smart account (EIP-7702 delegation to MetaMask's own contract).");
      } else {
        warnings.push(
          `This account has handed control to code at ${delegate} (EIP-7702). That code can move anything sent here; on test networks such accounts are often emptied by bots.`,
        );
      }
    }
  }

  if (ctx.existing.length >= MAX_CONTACTS) errors.push(`You can keep at most ${MAX_CONTACTS} contacts. Remove one before adding another.`);
  return errors.length ? { errors, warnings, notes } : { contact: Object.freeze({ name, address: address! }), errors, warnings, notes };
}

/** Rename keeps the address; the new name gets the same name checks. */
export function renameContact(
  list: readonly Contact[],
  address: string,
  newName: string,
  reserved: readonly string[] = [],
): { contacts: Contact[] } | { error: string } {
  const index = list.findIndex((c) => c.address.toLowerCase() === address.toLowerCase());
  if (index < 0) return { error: "That contact no longer exists; it may have been removed in another tab. Reload the page and try again." };
  const name = cleanName(newName);
  const issue = nameProblem(name, reserved);
  if (issue) return { error: issue };
  const clash = list.find((c, i) => i !== index && normalizeName(c.name) === normalizeName(name));
  if (clash) return { error: `You already have a contact called ${clash.name}. Choose a different name.` };
  const contacts = [...list];
  contacts[index] = Object.freeze({ name, address: list[index]!.address });
  return { contacts };
}

export function removeContact(list: readonly Contact[], address: string): Contact[] {
  return list.filter((c) => c.address.toLowerCase() !== address.toLowerCase());
}

/* ---------------------------------------------------------------- export / import */

export function exportContacts(list: readonly Contact[], networkKey: string): string {
  return JSON.stringify(
    { format: EXPORT_FORMAT, version: 1, network: networkKey, contacts: list.map((c) => ({ name: c.name, address: c.address })) },
    null,
    2,
  );
}

export type ParsedContactsFile =
  | { readonly ok: true; readonly network: string | null; readonly entries: readonly { readonly name: string; readonly address: string }[] }
  | { readonly ok: false; readonly error: string };

/** Checks only the shape; each entry still goes through `reviewContact` before it is saved. */
export function parseContactsFile(text: string): ParsedContactsFile {
  if (text.length > MAX_IMPORT_BYTES) return { ok: false, error: "The file is too large to be a contacts file. Choose a file exported from the Contacts panel." };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "The file could not be read as a contacts file. Choose a file exported from the Contacts panel." };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return { ok: false, error: "This is not an ETHPS contacts file. Choose a file exported from the Contacts panel." };
  const d = data as Record<string, unknown>;
  if (d.format !== EXPORT_FORMAT || d.version !== 1 || !Array.isArray(d.contacts)) return { ok: false, error: "This is not an ETHPS contacts file this version can read. Export the contacts again from the Contacts panel, then import that file." };
  if (d.contacts.length > MAX_CONTACTS) return { ok: false, error: `The file has more than ${MAX_CONTACTS} contacts. Remove some from the file, then import it again.` };
  const entries: { name: string; address: string }[] = [];
  for (const item of d.contacts) {
    const e = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    // Keep malformed rows (as empty strings) so the import preview can show them as skipped.
    entries.push({
      name: typeof e.name === "string" ? e.name.slice(0, 200) : "",
      address: typeof e.address === "string" ? e.address.slice(0, 100) : "",
    });
  }
  return { ok: true, network: typeof d.network === "string" ? d.network.slice(0, 32) : null, entries };
}

export interface ImportRow {
  readonly input: { readonly name: string; readonly address: string };
  readonly review: ContactReview;
}

/**
 * Reviews each imported entry against the saved contacts and the rows accepted before it, so a file
 * cannot add two contacts with the same name or address, or a look-alike of one of its own rows.
 */
export function reviewImport(
  entries: readonly { readonly name: string; readonly address: string }[],
  ctx: Omit<ContactContext, "onchain">,
  onchain: (address: string) => OnchainFacts | null | undefined,
): ImportRow[] {
  const accepted: Contact[] = [];
  return entries.map((input) => {
    const address = checksumOrNull(input.address.trim());
    const review = reviewContact(input, { ...ctx, existing: [...ctx.existing, ...accepted], onchain: address ? onchain(address) : undefined });
    if (review.contact) accepted.push(review.contact);
    return { input, review };
  });
}
