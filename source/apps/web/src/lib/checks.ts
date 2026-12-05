/**
 * Checks for values the user types into a form, shown next to the field while they type. The
 * services check everything again; these only catch the obvious mistakes before anything is asked.
 */
import { formatUnits, isAddress, parseUnits } from "viem";
import { NETWORK, TOKENS } from "@/lib/config";

const PLAIN_NUMBER = /^(\d+\.?\d*|\.\d+)$/;
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/i;
const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export type Contact = { readonly name: string; readonly address: string };

/** The amount in the token's smallest unit, or why it cannot be used. */
export function readAmount(text: string, decimals: number, symbol: string): { units: bigint } | { error: string } {
  const t = text.trim();
  if (!t) return { error: "The amount is empty. Type how much to pay, like 0.01." };
  if (t.startsWith("-")) return { error: "The amount cannot be negative. Type it without the minus sign, like 0.01." };
  if (!PLAIN_NUMBER.test(t)) return { error: "Type a plain number, like 0.01: no commas, spaces or letters." };
  if ((t.split(".")[1] ?? "").length > decimals) return { error: `${symbol} has at most ${decimals} decimal places.` };
  const units = parseUnits(`0${t}`.replace(/\.$/, ""), decimals);
  return units === 0n ? { error: "The amount must be more than 0. Type a larger amount, like 0.01." } : { units };
}

export const amountProblem = (text: string, decimals: number, symbol: string): string | null => {
  const read = readAmount(text, decimals, symbol);
  return "error" in read ? read.error : null;
};

/** A form's asset value as symbol and decimals; "ETH" is the network's own currency. */
export function assetOf(token: string): { symbol: string; decimals: number } {
  if (token === "ETH") return { symbol: NETWORK.currencySymbol, decimals: 18 };
  const t = TOKENS.find((x) => x.symbol === token);
  return { symbol: t?.symbol ?? token, decimals: t?.decimals ?? 18 };
}

export const unitsText = (units: bigint, decimals: number, symbol: string): string => `${formatUnits(units, decimals)} ${symbol}`;

export function addressProblem(text: string): string | null {
  const t = text.trim();
  if (!HEX_ADDRESS.test(t)) return "An address is 0x followed by 40 characters (0-9, a-f).";
  if (!isAddress(t)) return "This address has a typo: its capital and small letters do not match its checksum. Copy it again.";
  if (ZERO_ADDRESS.test(t)) return "This is the zero address. Nobody owns it, so anything sent there is lost.";
  return null;
}

/** The address a contact name or a pasted address stands for, or null. */
export function resolveAddress(text: string, contacts: readonly Contact[]): string | null {
  const t = text.trim();
  const contact = contacts.find((c) => c.name.toLowerCase() === t.toLowerCase());
  if (contact) return contact.address;
  return addressProblem(t) === null ? t : null;
}

export function recipientProblem(text: string, contacts: readonly Contact[], what = "recipient"): string | null {
  const t = text.trim();
  if (!t) return `Choose a contact or paste the ${what}'s address.`;
  if (contacts.some((c) => c.name.toLowerCase() === t.toLowerCase())) return null;
  if (t.toLowerCase().startsWith("0x")) return addressProblem(t);
  return `"${t}" is not one of your contacts. Pick one from the list or paste a 0x address.`;
}

export { sameAddress } from "#packages/core/wallet/index.js";

/** Unix seconds for a datetime-local value ("2026-12-01T09:30", the user's local time), or null. */
export function localSeconds(text: string): number | null {
  const m = LOCAL_DATE.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(y, mo - 1, d, h, mi);
  return date.getMonth() === mo - 1 && date.getDate() === d ? Math.floor(date.getTime() / 1000) : null;
}

/** A datetime-local value for a moment, e.g. the `min` of a date field. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Why a date cannot be used as a start or payment date: empty, not a real date, or already past. */
export function futureDateProblem(text: string, nowMs: number): string | null {
  if (!text) return "Pick a date and time.";
  const s = localSeconds(text);
  if (s === null) return "Pick a full, real date and time.";
  if (s * 1000 < Math.floor(nowMs / 60_000) * 60_000) return "This is in the past. Pick a date and time from now on.";
  return null;
}

/** How many periods fit between start and end: the most payments a recurring permission allows. */
export const periodsBetween = (start: number, end: number, period: number): number => Math.max(0, Math.ceil((end - start) / period));
