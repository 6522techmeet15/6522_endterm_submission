import { z } from "zod";
import { argumentIssue } from "../../shared/errors/errors.js";
import type { Address } from "../wallet/types.js";
import type { AddressBook } from "../permissions/address-book.js";
import { sanitizeUntrustedText } from "../tokens/erc20.js";

/**
 * What a model may pass to `propose_revoke`. Strict: there is no amount, recipient, data or chain
 * field, so a revoke cannot be turned into an approval or a transfer by adding arguments.
 */
const RevokeArgsSchema = z
  .object({
    token: z.string().trim().min(1).max(64).optional(),
    spender: z.string().trim().min(1).max(128).optional(),
    reason: z.string().max(240).optional(),
  })
  .strict();

export type NormalizedRevoke =
  | {
      readonly kind: "needs_token";
      /** A trusted label or a contract address; the controller resolves it against the list and chain. */
      readonly token: string;
      readonly spender: Address;
      readonly spenderSource: "address_book" | "literal_address";
      readonly spenderName?: string;
      readonly reason?: string;
    }
  | { readonly kind: "clarification"; readonly missing: readonly string[]; readonly questions: readonly string[] }
  | { readonly kind: "invalid"; readonly message: string; readonly details: readonly string[] };

/** Validates untrusted revoke arguments and resolves the spender. Never guesses a missing value. */
export function normalizeRevokeProposal(args: unknown, addressBook: AddressBook): NormalizedRevoke {
  const parsed = RevokeArgsSchema.safeParse(args);
  if (!parsed.success) {
    return {
      kind: "invalid",
      message: "Revoke arguments do not match the schema. Only `token`, `spender` and `reason` are accepted; a revoke has no amount.",
      details: parsed.error.issues.map((i) => argumentIssue(i)),
    };
  }
  const a = parsed.data;
  const missing: string[] = [];
  const questions: string[] = [];
  if (a.token === undefined) {
    missing.push("token");
    questions.push("Which token's approval should be revoked? Use a listed symbol or the token contract address from get_token_allowances.");
  }
  if (a.spender === undefined) {
    missing.push("spender");
    questions.push("Which spender should lose its approval? Use the spender address from get_token_allowances.");
  }
  let spender: Address | undefined;
  let spenderSource: "address_book" | "literal_address" = "literal_address";
  let spenderName: string | undefined;
  if (a.spender !== undefined) {
    const r = addressBook.resolve(a.spender);
    if (r.status === "invalid_address") {
      return { kind: "invalid", message: "Spender is not a valid Ethereum address (bad length, characters or EIP-55 checksum).", details: [] };
    }
    if (r.status === "resolved") {
      spender = r.address;
      spenderSource = r.source;
      spenderName = r.name;
    } else {
      missing.push("spender");
      questions.push(
        r.status === "ambiguous_name"
          ? `"${sanitizeUntrustedText(r.name)}" matches more than one contact. Ask the user which spender address they mean.`
          : `"${sanitizeUntrustedText(r.name)}" is not a contact. Use the exact spender address from get_token_allowances; never guess one.`,
      );
    }
  }
  if (missing.length || a.token === undefined || spender === undefined) return { kind: "clarification", missing, questions };
  return {
    kind: "needs_token",
    token: a.token,
    spender,
    spenderSource,
    ...(spenderName !== undefined ? { spenderName } : {}),
    ...(a.reason !== undefined ? { reason: a.reason } : {}),
  };
}
