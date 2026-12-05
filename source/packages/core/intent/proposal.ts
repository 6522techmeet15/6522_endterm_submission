import { parseEther } from "ethers";
import { z } from "zod";
import type { Address } from "../wallet/types.js";
import type { AccessLayerErrorCode } from "../../shared/errors/errors.js";
import { argumentIssue } from "../../shared/errors/errors.js";
import type { AddressBook } from "../permissions/address-book.js";
import { parseTokenAmount, UINT256_MAX } from "../tokens/erc20.js";
import type { TransferIntent } from "./transfer.js";

/**
 * Arguments an agent may pass to the `check_transfer` / `propose_transfer` tools.
 * Untrusted. Unknown fields (for example `"approved": true`, `"policy"`, `"from"`, `"tokenTrust"`,
 * `"amountRaw"`) are rejected.
 *
 * ETH: exactly one of `amountWei` / `amountEth`. Token: `token` plus the human `amount`.
 * No amount means "ask the user".
 */
export const TransferProposalArgsSchema = z
  .object({
    action: z.string().max(64).optional(),
    recipient: z.string().max(128).optional(),
    amountWei: z.string().max(80).optional(),
    amountEth: z.string().max(40).optional(),
    /** A label from the app's trusted token list, a 0x token contract address, or "ETH". */
    token: z.string().max(64).optional(),
    /** Human token amount such as "12.5". Converted with the token's decimals by trusted code. */
    amount: z.string().max(80).optional(),
    /**
     * A dollar amount the user wrote, such as "10", paid in ETH. Only intent-v9 and later convert it,
     * with the app's price feed; this function never does.
     */
    amountUsd: z.string().max(40).optional(),
    /**
     * The user's whole balance of the asset (#299), in place of an amount. Only intent-v13 works it out, from the user's
     * typed words and a checked read (layer/whole-balance.ts); this function never does.
     */
    wholeBalance: z.boolean().optional(),
    chainId: z.number().int().optional(),
    reason: z.string().max(240).optional(),
  })
  .strict();

export type TransferProposalArgs = z.infer<typeof TransferProposalArgsSchema>;

export const SUPPORTED_ACTIONS = ["transfer_eth", "transfer_erc20"] as const;


/**
 * What the trusted side knows about the token named in a proposal. `decimals` comes from the
 * trusted list for a listed token and from the contract for an unlisted one.
 */
export interface ProposalToken {
  readonly address: Address;
  readonly listed: boolean;
  readonly decimals: number;
}

export type NormalizedProposal =
  | {
      readonly kind: "intent";
      readonly intent: TransferIntent;
      readonly recipientSource: "address_book" | "literal_address";
      readonly recipientName?: string;
    }
  | {
      readonly kind: "clarification";
      readonly missing: readonly ("recipient" | "amount")[];
      readonly questions: readonly string[];
    }
  /** The arguments are well formed and name a token; call again with `ctx.token` resolved. */
  | { readonly kind: "needs_token"; readonly token: string }
  | { readonly kind: "invalid"; readonly code: AccessLayerErrorCode; readonly message: string; readonly details: readonly string[] };

const invalid = (code: AccessLayerErrorCode, message: string, details: readonly string[] = []): NormalizedProposal => ({
  kind: "invalid",
  code,
  message,
  details,
});

export interface NormalizeContext {
  readonly addressBook: AddressBook;
  readonly configuredChainId: number;
  /** The network's own currency symbol (for example "SepoliaETH"); `token` equal to it means ETH. */
  readonly nativeSymbol?: string;
  /** The token named by `token`, resolved by trusted code. Required to finish a token proposal. */
  readonly token?: ProposalToken;
}

/**
 * Deterministically converts untrusted agent arguments into a canonical TransferIntent,
 * a clarification request, or a structured error. Never guesses missing values.
 *
 * A token proposal takes two calls: the first validates the arguments and returns `needs_token`,
 * so nothing is read from the chain for malformed input; the caller resolves the token and calls
 * again with `ctx.token`.
 */
export function normalizeTransferProposal(raw: unknown, ctx: NormalizeContext): NormalizedProposal {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalid("INVALID_ARGUMENTS", "Proposal must be a JSON object.");
  }
  const action = (raw as Record<string, unknown>).action;
  if (action !== undefined && !(SUPPORTED_ACTIONS as readonly unknown[]).includes(action)) {
    return invalid("UNSUPPORTED_ACTION", `Unsupported action. Supported: ${SUPPORTED_ACTIONS.join(", ")}.`);
  }
  const parsed = TransferProposalArgsSchema.safeParse(raw);
  if (!parsed.success) {
    return invalid(
      "INVALID_ARGUMENTS",
      "Proposal does not match the expected schema.",
      parsed.error.issues.map((i) => argumentIssue(i)),
    );
  }
  const args = parsed.data;
  // An address the model does not have in full ("0x...", "0x... (address of Asha)", "0x15d3…6A65") cannot be paid:
  // it is a missing recipient, which the user is asked for, not a malformed one the model is told about. qwen3:1.7b
  // wrote "0x..." for "pay rahul" and for a request that named no one (#554).
  const recipient = args.recipient?.trim().startsWith("0x") && /\.\.\.|…/.test(args.recipient) ? undefined : args.recipient?.trim();
  if (args.amountUsd !== undefined) {
    // The intent layer converts a dollar amount before it gets here (intent-v13: usd.ts; MCP mode: mcp.ts); one that
    // arrives is not supported.
    return invalid("INVALID_ARGUMENTS", "Dollar amounts are not converted here. Give the amount in ETH with amountEth.");
  }
  if (args.wholeBalance !== undefined) {
    // intent-v13 works the whole balance out from a checked read (whole-balance.ts) before it gets here; any other
    // path (intent-v12, MCP mode, whose tools do not offer it) never turns it into a number.
    return invalid("INVALID_ARGUMENTS", "A whole-balance amount cannot be used here. Give the amount itself.");
  }

  const tokenText = args.token?.trim();
  if (tokenText === "") return invalid("INVALID_ARGUMENTS", "token must not be blank. Omit it for ETH.");
  const native =
    tokenText === undefined ||
    tokenText.toUpperCase() === "ETH" ||
    (ctx.nativeSymbol !== undefined && tokenText.toUpperCase() === ctx.nativeSymbol.toUpperCase());

  let amount: string | undefined;
  if (native) {
    if (args.action === "transfer_erc20") {
      return invalid("INVALID_ARGUMENTS", "transfer_erc20 needs `token`: a listed token symbol or a 0x token contract address.");
    }
    // `amount` is the token field. A call that names ETH itself (`action: "transfer_eth"` or `token: "ETH"`) and gives
    // the amount there means ETH, and is read as amountEth: small models do this most of the time (#554). One that
    // names no asset is still refused, never read as ETH: a model that left out `token` for "0.5 USDC" must not pay
    // 0.5 ETH.
    const namesEth = args.action === "transfer_eth" || tokenText !== undefined;
    // The model is shown `amount` alone (#572), so the message says how to give it, not the older fields.
    if (args.amount !== undefined && !namesEth) {
      return invalid("INVALID_ARGUMENTS", "`amount` names no asset: give it with its unit as the user wrote it: the number followed by ETH or the token's symbol, or a dollar sign before it. If the user gave a number alone, ask them which unit they meant.");
    }
    if (args.amount !== undefined && (args.amountEth !== undefined || args.amountWei !== undefined)) {
      return invalid("INVALID_ARGUMENTS", "Give one amount: `amount` with its unit, not also amountEth or amountWei.");
    }
    const amountEth = args.amountEth ?? args.amount;
    if (args.amountWei !== undefined && amountEth !== undefined) {
      return invalid("INVALID_ARGUMENTS", "Give exactly one of amountWei or amountEth, not both.");
    }
    if (args.amountWei !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/.test(args.amountWei)) {
        return invalid("INVALID_ARGUMENTS", "amountWei must be a non-negative integer string in wei (no sign, decimals or exponent).");
      }
      amount = args.amountWei;
    } else if (amountEth !== undefined) {
      if (!/^(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/.test(amountEth)) {
        return invalid("INVALID_ARGUMENTS", "amountEth must be a non-negative decimal string with at most 18 decimals.");
      }
      amount = parseEther(amountEth).toString();
    }
    if (amount !== undefined && BigInt(amount) > UINT256_MAX) {
      return invalid("INVALID_ARGUMENTS", "Amount exceeds uint256.");
    }
  } else {
    if (args.action === "transfer_eth") {
      return invalid("INVALID_ARGUMENTS", "transfer_eth cannot name a token. Use transfer_erc20, or omit `token` to send ETH.");
    }
    if (args.amountWei !== undefined || args.amountEth !== undefined) {
      return invalid("INVALID_ARGUMENTS", "For a token give `amount` (for example \"12.5\"), not amountEth or amountWei.");
    }
    // Everything that can be judged without the token is judged first, so that malformed
    // arguments never cause a read of a contract the model named.
    if (args.amount !== undefined && !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(args.amount)) {
      return invalid("INVALID_ARGUMENTS", "amount must be a plain non-negative decimal number such as \"12.5\" (no sign, spaces, commas or exponent).");
    }
    if (recipient && ctx.addressBook.resolve(recipient).status === "invalid_address") {
      return invalid("INVALID_ARGUMENTS", "Recipient is not a valid Ethereum address (bad length, characters or EIP-55 checksum).");
    }
    if (ctx.token === undefined) return { kind: "needs_token", token: tokenText };
    if (args.amount !== undefined) {
      const rawAmount = parseTokenAmount(args.amount, ctx.token.decimals);
      if (rawAmount === null) {
        return invalid(
          "INVALID_ARGUMENTS",
          `amount must be a plain non-negative decimal number with at most ${ctx.token.decimals} decimal places for this token (no sign, spaces, commas or exponent).`,
        );
      }
      amount = rawAmount.toString();
    }
  }

  const what = native ? "ETH" : "tokens";
  const missing: ("recipient" | "amount")[] = [];
  const questions: string[] = [];
  if (!recipient) {
    missing.push("recipient");
    questions.push(`Who should receive the ${what}? Give an address-book name or a 0x address.`);
  }
  if (amount === undefined) {
    missing.push("amount");
    questions.push(native ? "How much ETH should be sent?" : "How much of the token should be sent?");
  }

  let resolved: { address: string; source: "address_book" | "literal_address"; name?: string } | undefined;
  if (recipient) {
    const r = ctx.addressBook.resolve(recipient);
    if (r.status === "invalid_address") {
      return invalid("INVALID_ARGUMENTS", "Recipient is not a valid Ethereum address (bad length, characters or EIP-55 checksum).");
    }
    if (r.status === "unknown_name") {
      missing.push("recipient");
      questions.push(`"${r.name}" is not in the address book. Ask the user for the exact address or to add the contact.`);
    } else if (r.status === "ambiguous_name") {
      missing.push("recipient");
      questions.push(`"${r.name}" matches more than one address-book entry. Ask the user which one.`);
    } else {
      resolved = r.name !== undefined ? { address: r.address, source: r.source, name: r.name } : { address: r.address, source: r.source };
    }
  }

  if (missing.length > 0 || !resolved || amount === undefined) {
    return { kind: "clarification", missing: [...new Set(missing)], questions };
  }

  // The model may state a chain, but only to be compared with the configured one; never to select it.
  const chainId = args.chainId ?? ctx.configuredChainId;
  const reason = args.reason !== undefined ? { reason: args.reason } : {};
  const intent: TransferIntent =
    native || ctx.token === undefined
      ? { schemaVersion: "1.0", kind: "native_transfer", chainId, recipient: resolved.address, amountWei: amount, ...reason }
      : {
          schemaVersion: "1.0",
          kind: "erc20_transfer",
          chainId,
          recipient: resolved.address,
          token: ctx.token.address,
          amountRaw: amount,
          // Trust comes from the app's token list via `ctx.token`, never from the arguments.
          tokenTrust: ctx.token.listed ? "listed" : "unlisted",
          ...reason,
        };
  return resolved.name !== undefined
    ? { kind: "intent", intent, recipientSource: resolved.source, recipientName: resolved.name }
    : { kind: "intent", intent, recipientSource: resolved.source };
}
