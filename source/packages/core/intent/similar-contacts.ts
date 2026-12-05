import type { AddressBook } from "../permissions/address-book.js";
import type { ClarificationReason, GroundOutcome } from "./layer.js";

/**
 * "Did you mean" for a contact name with no exact match (AddressBook.suggest). The similar saved names
 * travel as `choices` on an UNKNOWN_CONTACT reason, for the trusted page to show as buttons; a click
 * sends the saved name as the user's own message. Models never see the names: `withoutContactChoices`
 * removes them from every result before it reaches one.
 */

/** Model-facing guidance when similar contacts exist. Written so it holds with or without buttons. */
export const SIMILAR_CONTACTS_QUESTION =
  "No contact has exactly this name, but some saved contacts have similar names (not shown to you). Ask the user which contact they meant, by its exact name, or for a 0x address. Do not say the contact does not exist.";

/** The UNKNOWN_CONTACT reason with the similar saved names as choices, or null when none are close. */
export function similarContactsReason(addressBook: Pick<AddressBook, "suggest" | "resolve">, name: unknown): ClarificationReason | null {
  const names = typeof name === "string" ? addressBook.suggest(name) : [];
  if (names.length === 0) return null;
  const choices = names.map((n) => {
    const r = addressBook.resolve(n);
    return { label: n, reply: n, ...(r.status === "resolved" ? { address: r.address } : {}) };
  });
  return { field: "recipient", code: "UNKNOWN_CONTACT", choices };
}

/** A clarification about an unknown contact, with similar saved names added when there are any. */
export function withSimilarContacts(out: GroundOutcome, args: unknown, addressBook: Pick<AddressBook, "suggest" | "resolve">): GroundOutcome {
  if (out.kind !== "clarification" || !out.reasons.some((r) => r.code === "UNKNOWN_CONTACT")) return out;
  const recipient = typeof args === "object" && args !== null ? (args as { recipient?: unknown }).recipient : undefined;
  const similar = similarContactsReason(addressBook, recipient);
  if (!similar) return out;
  return {
    ...out,
    questions: [...out.questions, SIMILAR_CONTACTS_QUESTION],
    reasons: out.reasons.map((r) => (r.code === "UNKNOWN_CONTACT" ? similar : r)),
  };
}

/** The tool result as a model may see it: contact suggestions removed. Anything else is returned as is. */
export function withoutContactChoices<T>(toolResult: T): T {
  const result = (toolResult as { result?: unknown } | null)?.result as { reasons?: unknown } | undefined;
  if (typeof result !== "object" || result === null || !Array.isArray(result.reasons)) return toolResult;
  const reasons = result.reasons as unknown[];
  if (!reasons.some(isContactChoice)) return toolResult;
  return {
    ...toolResult,
    result: { ...result, reasons: reasons.map((r) => (isContactChoice(r) ? { field: r.field, code: r.code } : r)) },
  };
}

function isContactChoice(r: unknown): r is { field: unknown; code: unknown; choices: unknown } {
  return typeof r === "object" && r !== null && (r as { code?: unknown }).code === "UNKNOWN_CONTACT" && "choices" in r;
}
