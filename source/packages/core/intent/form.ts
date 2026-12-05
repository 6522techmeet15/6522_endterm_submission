import { ensPointsTo, ensPrompt, ensRecipientStep } from "./ens-recipient.js";
import type { FieldProvenance, GroundContext, GroundOutcome } from "./layer.js";
import { normalizeTransferProposal, type TransferProposalArgs } from "./proposal.js";

/**
 * Direct mode (issue #22): a transfer the user enters in the app's own form, with no model involved.
 *
 * The values are the user's own, so there is nothing to trace back to a chat message. They still go
 * through the same normaliser as a model's proposal (schema, address checksum, contact lookup, amount
 * parsing with the token's decimals), and the controller then runs the same checks on the result.
 * Only the trusted page can call this; it is not part of the agent's port.
 */

/** What the user typed or picked in the form. */
export interface UserTransferForm {
  /** A contact name from the address book, a 0x address, or an ENS name (#180). */
  readonly recipient: string;
  /** "ETH" (or the network's own currency symbol), a symbol from the trusted token list, or a 0x token contract. */
  readonly asset: string;
  /** A plain decimal such as "0.5". */
  readonly amount: string;
}

/** The tag every form proposal carries in place of an intent-layer version. */
export const DIRECT_FORM_VERSION = "direct-form";

const FORM = { kind: "form" } as const;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The form as proposal arguments, in the shape the shared normaliser reads. */
export function formToArgs(form: UserTransferForm, nativeSymbol?: string): TransferProposalArgs {
  const recipient = text(form.recipient);
  const asset = text(form.asset);
  const amount = text(form.amount);
  const native =
    asset === "" || asset.toUpperCase() === "ETH" || (nativeSymbol !== undefined && asset.toUpperCase() === nativeSymbol.toUpperCase());
  return {
    action: native ? "transfer_eth" : "transfer_erc20",
    ...(recipient ? { recipient } : {}),
    ...(native ? (amount ? { amountEth: amount } : {}) : { token: asset, ...(amount ? { amount } : {}) }),
  };
}

/** Grounds a form like the intent layer grounds a model's proposal, with every value marked as the user's. */
export function groundUserForm(form: UserTransferForm, ctx: GroundContext): GroundOutcome {
  const args = formToArgs(form, ctx.nativeSymbol);
  // An ENS name is looked up by trusted code first, as for a model's proposal; the user ticks its address.
  const step = ensRecipientStep(args, ctx);
  if (step.kind === "needs_ens" || step.kind === "invalid") return step;
  const ens = step.kind === "resolved" ? step.ens : undefined;
  const n = normalizeTransferProposal(step.kind === "resolved" ? step.args : args, ctx);
  if (n.kind === "invalid" || n.kind === "needs_token") return n;
  if (n.kind === "clarification") {
    return { kind: "clarification", missing: n.missing, questions: n.questions, reasons: n.missing.map((field) => ({ field, code: "MISSING_VALUE" })) };
  }
  const contact = ens ? ctx.addressBook.entries().find((e) => e.address.toLowerCase() === ens.address.toLowerCase())?.name : undefined;
  const provenance: FieldProvenance[] = [
    ens !== undefined
      ? {
          field: "recipient",
          sources: [FORM],
          decision: contact !== undefined ? "ok" : "confirm",
          label: `${ens.name}, typed in the Direct form. ${ensPointsTo(ens, contact)}`,
        }
      : {
          field: "recipient",
          sources: [FORM],
          decision: "ok",
          label: n.recipientName !== undefined ? `${n.recipientName}, picked in the Direct form` : "Typed in the Direct form",
        },
    { field: "amount", sources: [FORM], decision: "ok", label: "Typed in the Direct form" },
  ];
  return {
    kind: "intent",
    intent: n.intent,
    ...(ens !== undefined
      ? { recipientSource: "ens" as const, recipientName: ens.name }
      : { recipientSource: n.recipientSource, ...(n.recipientName !== undefined ? { recipientName: n.recipientName } : {}) }),
    provenance,
    confirmations: ens !== undefined && contact === undefined ? [{ field: "recipient", prompt: ensPrompt(ens) }] : [],
  };
}

/**
 * A swap the user enters in the form. Like a model's `propose_swap`, it names only the two assets and
 * one amount; the app sets the quote, slippage, minimum or maximum, fee tier, router, deadline and
 * recipient (always the user). The form's values are the user's own, so they are not grounded; a model's are (intent/layer/swap.ts).
 */
export interface UserSwapForm {
  /** What the user pays: "ETH" or a listed token. */
  readonly pay: string;
  /** What the user receives: "ETH" or a listed token. */
  readonly receive: string;
  readonly amount: string;
  /** Whether `amount` is what the user pays (exact input) or what they receive (exact output). */
  readonly side: "pay" | "receive";
}

/** The swap form as `propose_swap` arguments. Only the exact word "receive" makes it exact output. */
export function swapFormToArgs(form: UserSwapForm): { tokenIn?: string; tokenOut?: string; amountIn?: string; amountOut?: string } {
  const pay = text(form.pay);
  const receive = text(form.receive);
  const amount = text(form.amount);
  return {
    ...(pay ? { tokenIn: pay } : {}),
    ...(receive ? { tokenOut: receive } : {}),
    ...(amount ? (form.side === "receive" ? { amountOut: amount } : { amountIn: amount }) : {}),
  };
}

