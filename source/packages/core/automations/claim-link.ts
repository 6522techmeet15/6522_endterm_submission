/**
 * Claim links: a ClaimTicket (types.ts) in the URL fragment of the app's own address, `<app>/#t=<ticket>`.
 * The app opens it under Receive a payment on its Wallet page. The ticket is base64url (no padding)
 * of its JSON. A browser never sends the fragment to a server.
 *
 * A ticket holds public data only (the signed permission and its terms), never a key. A link is
 * untrusted input, so `decodeClaimTicket` checks every field strictly. Even a valid ticket only
 * describes the permission: the enforcers decide what a claim can take, and the app should show
 * a token from its own trusted list rather than trust the ticket's symbol or title.
 */
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import type { Address, Hex } from "../wallet/types.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import type { AutomationAsset, ClaimTicket, GrantedPermissionInfo } from "./types.js";
import { UINT256_MAX } from "../tokens/erc20.js";

/** The Delegation Framework's "anyone may redeem" delegate (ANY_BENEFICIARY): a claim link's delegate. */
export const ANY_DELEGATE = "0x0000000000000000000000000000000000000a11" as Address;

/** Longest encoded ticket accepted, in characters. One delegation needs about 6,000. */
export const MAX_CLAIM_TICKET_LENGTH = 16_384;
/** Longest title a ticket carries. Longer titles are cut when a ticket is made. */
export const MAX_CLAIM_TITLE_LENGTH = 200;

/** Latest time the kit's term encoders accept (31 Dec 9999), in unix seconds. */
const MAX_TIMESTAMP = 253_402_300_799;

const BROKEN_LINK_MESSAGE =
  "This claim link is damaged or incomplete, so nothing can be claimed with it. Ask the payer to copy the link from the app again and send it to you.";
const NEWER_LINK_MESSAGE = "This claim link was made by a newer version of the app. Reload the app, then open the link again.";
const CANNOT_MAKE_LINK_MESSAGE =
  "The app could not make a claim link for this permission because its details are incomplete or too long. Use Pay now in Activity instead, or ask for the permission again.";

const address = z
  .string()
  .refine((s) => /^0x[0-9a-fA-F]{40}$/.test(s) && isAddress(s))
  .transform((s) => getAddress(s) as Address);
const hexBytes = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})+$/)
  .transform((s) => s.toLowerCase() as Hex);
const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((s) => s.toLowerCase() as Hex);
const time = z.number().int().min(0).max(MAX_TIMESTAMP);
const symbol = z.string().min(1).max(32).refine(isPlainText);

const assetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("native"), symbol, decimals: z.literal(18) }).strict(),
  z.object({ kind: z.literal("erc20"), token: address, symbol, decimals: z.number().int().min(0).max(36) }).strict(),
]);

const ticketSchema = z
  .object({
    v: z.literal(1),
    chainId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    delegationManager: address,
    context: hexBytes,
    permissionId: hash,
    delegate: address,
    payee: address,
    asset: assetSchema,
    kind: z.enum(["periodic", "stream", "allowance"]),
    // One check: zod runs a refinement even after a failed regex, and BigInt throws on "1.5".
    amount: z.string().refine((s) => /^[1-9][0-9]{0,77}$/.test(s) && BigInt(s) <= UINT256_MAX),
    startTime: time,
    expiry: time.refine((n) => n > 0),
    title: z.string().max(MAX_CLAIM_TITLE_LENGTH).refine(isPlainText),
  })
  .strict()
  .refine((t) => t.expiry > t.startTime);

/** base64url (no padding) of the ticket's JSON. Throws AccessLayerError INVALID_ARGUMENTS for a ticket the app would refuse to claim. */
export function encodeClaimTicket(t: ClaimTicket): string {
  const parsed = ticketSchema.safeParse(t);
  if (!parsed.success) throw new AccessLayerError("INVALID_ARGUMENTS", CANNOT_MAKE_LINK_MESSAGE);
  const encoded = toBase64Url(new TextEncoder().encode(JSON.stringify(parsed.data)));
  if (encoded.length > MAX_CLAIM_TICKET_LENGTH) throw new AccessLayerError("INVALID_ARGUMENTS", CANNOT_MAKE_LINK_MESSAGE);
  return encoded;
}

/** Reads the `t` value of a claim link. Throws AccessLayerError INVALID_ARGUMENTS for anything malformed. */
export function decodeClaimTicket(encoded: string): ClaimTicket {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > MAX_CLAIM_TICKET_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new AccessLayerError("INVALID_ARGUMENTS", BROKEN_LINK_MESSAGE);
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(encoded)));
  } catch {
    throw new AccessLayerError("INVALID_ARGUMENTS", BROKEN_LINK_MESSAGE);
  }
  const parsed = ticketSchema.safeParse(json);
  if (parsed.success) return freezeTicket(parsed.data);
  const version = typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>).v : undefined;
  if (typeof version === "number" && Number.isInteger(version) && version > 1) throw new AccessLayerError("INVALID_ARGUMENTS", NEWER_LINK_MESSAGE);
  throw new AccessLayerError("INVALID_ARGUMENTS", BROKEN_LINK_MESSAGE);
}

/**
 * `${baseUrl}#t=<ticket>`: the app's own page (its folder serves index.html), which opens the ticket in
 * its Wallet page. `baseUrl` is the app's folder, e.g. new URL("./", location.href).href (a
 * missing final "/" is added).
 */
export function claimUrl(baseUrl: string, t: ClaimTicket): string {
  const base = baseUrl === "" || baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${base}#t=${encodeClaimTicket(t)}`;
}

/**
 * The ticket for a granted permission, or null when the app could not claim with it: not exactly one
 * recipient, an asset, amount or kind the app could not read, no end date, or too long for a link.
 * `title` is code-written (control characters removed, cut to MAX_CLAIM_TITLE_LENGTH).
 */
export function ticketFromPermission(p: GrantedPermissionInfo, title: string): ClaimTicket | null {
  const payee = p.payees.length === 1 ? p.payees[0] : undefined;
  if (!payee || p.kind === "unknown" || p.asset.kind === "unknown" || p.amount === null || p.amount <= 0n || p.expiry === null) return null;
  const asset: AutomationAsset = p.asset;
  const ticket: ClaimTicket = {
    v: 1,
    chainId: p.chainId,
    delegationManager: p.delegationManager,
    context: p.context,
    permissionId: p.permissionId,
    delegate: p.delegate,
    payee,
    asset,
    kind: p.kind,
    amount: p.amount.toString(),
    startTime: p.startTime ?? 0,
    expiry: p.expiry,
    title: cleanTitle(title),
  };
  const parsed = ticketSchema.safeParse(ticket);
  if (!parsed.success) return null;
  const encodedLength = toBase64Url(new TextEncoder().encode(JSON.stringify(parsed.data))).length;
  return encodedLength <= MAX_CLAIM_TICKET_LENGTH ? freezeTicket(parsed.data) : null;
}

/** No control characters (C0, DEL, C1): ticket text is shown in the app. */
function isPlainText(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (isControl(text.charCodeAt(i))) return false;
  return true;
}

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function cleanTitle(title: string): string {
  const plain = Array.from(String(title), (ch) => (isControl(ch.charCodeAt(0)) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= MAX_CLAIM_TITLE_LENGTH) return plain;
  let cut = MAX_CLAIM_TITLE_LENGTH - 3;
  const next = plain.charCodeAt(cut);
  if (next >= 0xdc00 && next <= 0xdfff) cut -= 1; // never split a surrogate pair
  return `${plain.slice(0, cut).trimEnd()}...`;
}

function freezeTicket(t: z.infer<typeof ticketSchema>): ClaimTicket {
  const asset: AutomationAsset = Object.freeze({ ...t.asset });
  return Object.freeze({ ...t, asset });
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Throws on text that is not base64url. */
function fromBase64Url(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new RangeError("bad length");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
