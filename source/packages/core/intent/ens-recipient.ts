import { looksLikeEnsName, normalizeEnsName } from "../ens/ens.js";
import type { FieldConfirmation, FieldProvenance, GroundContext, GroundEns, GroundOutcome, ValueSource } from "./layer.js";

/**
 * An ENS name as a transfer's recipient (#180), for every grounding that supports one (intent-v10 and
 * later, MCP mode, the Direct form). Grounding stays synchronous: a recipient written like an ENS name
 * that is no contact's exact name returns `needs_ens`; trusted code looks the name up in the network's
 * registry and grounds again with `ctx.ens`. The grounding then sees the address in place of the name,
 * and `asEnsRecipient` says on the card which name it came from.
 *
 * A contact saved under exactly that name wins, as for any name: the address book is the user's own.
 */

export type EnsRecipientStep =
  /** The recipient is no ENS name: ground the arguments as they are. */
  | { readonly kind: "none" }
  /** The name was looked up: ground `args`, whose recipient is now its address, then call `asEnsRecipient`. */
  | { readonly kind: "resolved"; readonly args: Readonly<Record<string, unknown>>; readonly ens: GroundEns }
  | Extract<GroundOutcome, { readonly kind: "needs_ens" | "invalid" }>;

const NONE: EnsRecipientStep = { kind: "none" };

export function ensRecipientStep(args: unknown, ctx: GroundContext): EnsRecipientStep {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return NONE;
  const raw = (args as { recipient?: unknown }).recipient;
  if (typeof raw !== "string" || !looksLikeEnsName(raw)) return NONE;
  if (ctx.addressBook.resolve(raw).status !== "unknown_name") return NONE;
  const name = normalizeEnsName(raw);
  if (name === null) {
    return {
      kind: "invalid",
      code: "INVALID_ARGUMENTS",
      message: `"${raw.trim().slice(0, 64)}" is not a valid ENS name (it may use look-alike or unsupported characters). Ask the user for the exact name or the 0x address.`,
      details: [],
    };
  }
  if (ctx.ens === undefined || ctx.ens.name !== name) return { kind: "needs_ens", name };
  return { kind: "resolved", args: { ...(args as Record<string, unknown>), recipient: ctx.ens.address }, ens: ctx.ens };
}

/**
 * An intent grounded from an ENS name's address, said as such: the card names the ENS name, and its
 * recipient line says the address came from the name. A name the user typed points to an address they
 * never saw, so the card asks them to tick it, unless it is one of their contacts or they typed that
 * address themselves. Anything else the grounding decided (a document, pasted text, a reading of a
 * changed request) stands, with the name added to its line.
 */
export function asEnsRecipient(out: GroundOutcome, ens: GroundEns, ctx: Pick<GroundContext, "addressBook">): GroundOutcome {
  if (out.kind !== "intent") return out;
  const contact = ctx.addressBook.entries().find((e) => e.address.toLowerCase() === ens.address.toLowerCase())?.name;
  const before = out.provenance.find((f) => f.field === "recipient");
  const recipient = before ? ensField(before, ens, contact) : undefined;
  const provenance = out.provenance.map((f) => (f.field === "recipient" && recipient ? recipient : f));
  const confirmations: FieldConfirmation[] =
    recipient && recipient.decision === "confirm" && !out.confirmations.some((c) => c.field === "recipient")
      ? [...out.confirmations, { field: "recipient", prompt: ensPrompt(ens) }]
      : [...out.confirmations];
  return { ...out, recipientSource: "ens", recipientName: ens.name, provenance, confirmations };
}

/** Where an ENS name's address points, for a card line. */
export function ensPointsTo(ens: GroundEns, contact: string | undefined): string {
  return contact !== undefined
    ? `On ${ens.network} it points to ${shortAddress(ens.address)}, your contact ${contact}.`
    : `On ${ens.network} it points to ${shortAddress(ens.address)}, which is not one of your contacts.`;
}

/** The tick for an ENS name's address. */
export function ensPrompt(ens: GroundEns): string {
  return `The ENS name ${ens.name} points to ${ens.address} on ${ens.network}. I have checked that this is the address I want to pay.`;
}

function ensField(f: FieldProvenance, ens: GroundEns, contact: string | undefined): FieldProvenance {
  // The grounding read the typed name as a contact of that name (see the intent-v10 lexicon).
  const sources: ValueSource[] = f.sources.map((s) =>
    s.kind === "contact" && s.name.toLowerCase() === ens.name ? { kind: "ens", name: ens.name, turnId: s.turnId } : s,
  );
  const typedName = sources.some((s) => s.kind === "ens");
  const typedAddress = sources.some((s) => s.kind === "user" || s.kind === "contact");
  if (f.decision === "ok" && typedName && !typedAddress) {
    return {
      field: "recipient",
      sources,
      decision: contact !== undefined ? "ok" : "confirm",
      label: `${ens.name}, the ENS name you typed. ${ensPointsTo(ens, contact)}`,
    };
  }
  return { ...f, sources, label: `${f.label} ENS name ${ens.name}: ${ensPointsTo(ens, contact)}` };
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
