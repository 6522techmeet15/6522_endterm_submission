import { ensPointsTo, ensRecipientStep } from "./ens-recipient.js";
import { formatUsdCents } from "../pricing/eth-usd.js";
import { asksForUsd, usdTransferArgs } from "./layer/usd.js";
import { normalizeTransferProposal } from "./proposal.js";
import type { FieldConfirmation, FieldProvenance, GroundContext, GroundOutcome, IntentLayer, SwapGroundOutcome } from "./layer.js";

/**
 * The intent layer for MCP mode (apps/mcp): an assistant outside this page (Claude Code) chats with the
 * user and calls the tools. The page never sees the user's words, so it cannot check that a value came
 * from them, and it does not pretend to: every value is marked as asked for by the assistant.
 *
 * What it still decides, from the user's own data only:
 * - a recipient from the user's contacts is fine as it is (the card names the contact);
 * - any other address needs the user's tick on the card (`CONFIRMATION_REQUIRED` until given);
 * - an ENS name (#180) is looked up by trusted code (`needs_ens`); its address is then judged like any
 *   other: fine when it is a contact's, otherwise the user ticks it, with the name on the card.
 * Amounts are limited by the user's spending limit like every proposal. All the usual checks run.
 * A dollar amount (`amountUsd`) is paid in ETH converted at the app's own price (`needs_price`), never the
 * assistant's; the card shows the conversion. A whole balance (`wholeBalance`) is never offered here: only the
 * user's own typed words can ask for all of it (whole-balance.ts), and this page never sees them.
 * A swap's assets and amount are likewise the assistant's; it always pays out to the user.
 *
 * Not a numbered version (`versions/`): it is a different mode, not a successor of the numbered versions, and the
 * intent-layer suite does not apply to it (that suite feeds the layer the user's messages).
 */
export const MCP_INTENT_LAYER_VERSION = "intent-mcp-v1";

/** `assistant`: the MCP client's name for the card ("Claude", "Codex", or "the assistant"). */
export function createMcpIntentLayer(assistant = "Claude"): IntentLayer {
  const Assistant = assistant.charAt(0).toUpperCase() + assistant.slice(1);
  return {
    version: MCP_INTENT_LAYER_VERSION,
    observeUserMessage: () => undefined,
    observeToolResult: () => undefined,
    forgetTurn: () => undefined,
    reset: () => undefined,
    groundSwap(): SwapGroundOutcome {
      const asked = (field: "pay" | "receive" | "amount", label: string): FieldProvenance => ({ field, sources: [{ kind: "assistant" }], decision: "ok", label });
      return {
        kind: "intent",
        provenance: [asked("pay", `The asset ${assistant} chose to pay with`), asked("receive", `The asset ${assistant} chose to receive`), asked("amount", `The amount ${assistant} asked for`)],
        confirmations: [],
      };
    },
    groundTransfer(args: unknown, ctx: GroundContext): GroundOutcome {
      const step = ensRecipientStep(args, ctx);
      if (step.kind === "needs_ens" || step.kind === "invalid") return step;
      const ens = step.kind === "resolved" ? step.ens : undefined;
      let input = step.kind === "resolved" ? step.args : args;
      let usdCents: bigint | undefined;
      if (asksForUsd(input)) {
        const usd = usdTransferArgs(input, ctx);
        if (usd.kind !== "converted") return usd;
        input = usd.args;
        usdCents = usd.cents;
      }
      const n = normalizeTransferProposal(input, ctx);
      if (n.kind === "invalid" || n.kind === "needs_token") return n;
      if (n.kind === "clarification") {
        return { kind: "clarification", missing: n.missing, questions: n.questions, reasons: n.missing.map((field) => ({ field, code: "MISSING_VALUE" })) };
      }
      // A contact by name, or a typed address that is one of the user's contacts.
      const recipientAddress = n.intent.recipient.toLowerCase();
      const contact =
        (n.recipientSource === "address_book" ? n.recipientName : undefined) ??
        ctx.addressBook.entries().find((e) => e.address.toLowerCase() === recipientAddress)?.name;
      const recipient: FieldProvenance =
        ens !== undefined
          ? {
              field: "recipient",
              sources: [{ kind: "assistant", ...(contact !== undefined ? { contact } : {}) }],
              decision: contact !== undefined ? "ok" : "confirm",
              label: `${ens.name}, an ENS name ${assistant} gave. ${ensPointsTo(ens, contact)}`,
            }
          : contact !== undefined
            ? { field: "recipient", sources: [{ kind: "assistant", contact }], decision: "ok", label: `${contact}, one of your contacts` }
            : { field: "recipient", sources: [{ kind: "assistant" }], decision: "confirm", label: `An address ${assistant} gave. It is not one of your contacts.` };
      if (usdCents !== undefined && n.intent.kind !== "native_transfer") {
        return { kind: "invalid", code: "INVALID_ARGUMENTS", message: "amountUsd pays dollars in ETH only. Omit `token`.", details: [] };
      }
      const amount: FieldProvenance = {
        field: "amount",
        sources: [{ kind: "assistant" }],
        decision: "ok",
        label:
          usdCents !== undefined
            ? `$${formatUsdCents(usdCents)}, the dollar amount ${assistant} asked for, paid in ETH at ETHPS's own price`
            : `The amount ${assistant} asked for`,
      };
      const confirmations: FieldConfirmation[] =
        contact !== undefined
          ? []
          : ens !== undefined
            ? [{ field: "recipient", prompt: `${Assistant} gave the ENS name ${ens.name}, which points to ${ens.address} on ${ens.network} and is not one of my contacts. I checked it is the address I want to pay.` }]
            : [{ field: "recipient", prompt: `${Assistant} gave this address and it is not one of my contacts. I checked it is the address I want to pay.` }];
      return {
        kind: "intent",
        intent: n.intent,
        ...(ens !== undefined
          ? { recipientSource: "ens" as const, recipientName: ens.name }
          : { recipientSource: n.recipientSource, ...(n.recipientName !== undefined ? { recipientName: n.recipientName } : {}) }),
        provenance: [recipient, amount],
        confirmations,
        ...(usdCents !== undefined ? { usdCents: usdCents.toString() } : {}),
      };
    },
  };
}
