/** The Wallet page's Send and Swap forms and their result wording. Only the user fills its fields, never a model or a document. */
import type { SwapReviewInfo } from "#packages/core/controller/index.js";
import type { UserSwapForm, UserTransferForm } from "#packages/core/intent/index.js";
import type { Tone } from "../../../lib/utils.js";

/** Send or Swap: which form is shown. */
export type DirectMode = "send" | "swap" | "limit";

/** The form's values, exactly as typed. Anything that is not text becomes an empty value. */
export function readDirectForm(data: FormData): UserTransferForm {
  const text = (name: string): string => {
    const v = data.get(name);
    return typeof v === "string" ? v : "";
  };
  return { recipient: text("recipient"), asset: text("asset"), amount: text("amount") };
}

/** The swap form's values. Anything that is not text becomes an empty value; the side is "pay" unless it says "receive". */
export function readSwapForm(data: FormData): UserSwapForm {
  const text = (name: string): string => {
    const v = data.get(name);
    return typeof v === "string" ? v : "";
  };
  return { pay: text("pay"), receive: text("receive"), amount: text("amount"), side: text("side") === "receive" ? "receive" : "pay" };
}

export interface DirectStatus {
  readonly connected: boolean;
  readonly onExpectedNetwork: boolean;
  readonly networkName: string;
  /** New proposals are paused after repeated rejections; only the user resumes them. */
  readonly paused: boolean;
}

export const CHECK_TONES: Readonly<Record<string, Tone>> = { pass: "positive", warn: "caution", fail: "negative", skipped: "neutral" };

export const CHECK_WORDS: Readonly<Record<string, string>> = { pass: "OK", warn: "Warning", fail: "Failed", skipped: "Skipped" };

/** Plain words for a value the form is missing; the controller's own questions are written for the model. */
export function missingItems(missing: readonly string[], form: UserTransferForm): string[] {
  const out: string[] = [];
  if (missing.includes("recipient")) {
    out.push(form.recipient.trim() ? `"${form.recipient.trim()}" is not one of your contacts. Pick a contact, or type a 0x address or an ENS name such as alice.eth.` : "Fill in the recipient.");
  }
  if (missing.includes("amount")) out.push("Fill in the amount.");
  return out;
}

/** The note the chat shows when the model is unavailable. */
export const MODEL_UNAVAILABLE_NOTE = "The assistant is unavailable right now. You can still pay and swap from Wallet in the sidebar: the same checks run and you approve as usual.";

const unit = (side: SwapReviewInfo["tokenIn"]): string => (side.native ? "ETH" : (side.symbol ?? "tokens"));

/** One line: what the user pays and receives, as the controller worked it out from the live quote. */
export function swapSummary(swap: SwapReviewInfo): string {
  return swap.mode === "exact_input"
    ? `Pay ${swap.amountIn} ${unit(swap.tokenIn)}, receive at least ${swap.minAmountOut} ${unit(swap.tokenOut)} (quote ${swap.quotedAmountOut}).`
    : `Receive exactly ${swap.amountOut} ${unit(swap.tokenOut)}, pay at most ${swap.maxAmountIn} ${unit(swap.tokenIn)} (quote ${swap.quotedAmountIn}).`;
}

/** Plain words for what the swap form is missing; the controller's own questions are written for the model. */
export function missingSwapItems(missing: readonly string[], form: UserSwapForm): string[] {
  const out: string[] = [];
  if (missing.includes("tokenIn")) out.push(form.pay.trim() ? `"${form.pay.trim()}" is not on the trusted token list.` : "Choose what you pay.");
  if (missing.includes("tokenOut")) out.push(form.receive.trim() ? `"${form.receive.trim()}" is not on the trusted token list.` : "Choose what you receive.");
  if (missing.includes("amountIn")) out.push("Fill in the amount.");
  return out;
}
