import type { Address } from "../wallet/types.js";
import type { AccessLayerErrorCode } from "../../shared/errors/errors.js";
import type { AddressBook } from "../permissions/address-book.js";
import type { TransferIntent } from "./transfer.js";

/**
 * The intent layer decides whether the values in a model's proposal are values the user actually
 * chose. This file is the interface the layers implement: the one the app ships (`layer/`) and the MCP
 * layer (`mcp.ts`).
 *
 * The trusted page feeds the layer everything that reaches the model (the user's own messages and
 * the tool results the registry returned), so the layer can look up where a proposed value came from
 * instead of believing the model.
 */

/** Fields of a proposal whose origin is tracked. A swap's are "pay" and "receive" (its two assets) and "amount". */
export type IntentField = "recipient" | "amount" | "pay" | "receive";

/** One place a value was seen. The model never supplies these; the layer records them. */
export type ValueSource =
  /** Typed by the user in the chat. `quote` is a short excerpt of that message. */
  | { readonly kind: "user"; readonly turnId: string; readonly quote: string }
  /** A contact from the user's own address book that the user named in the chat. */
  | { readonly kind: "contact"; readonly name: string; readonly turnId: string }
  /**
   * An ENS name the user typed in the chat (#180). The address is the one trusted code read from the
   * network's ENS registry for that name; the user never saw it, so the card shows it.
   */
  | { readonly kind: "ens"; readonly name: string; readonly turnId: string }
  /** A field of a document or web page the user shared (verified by the document reader, still untrusted). */
  | { readonly kind: "document"; readonly documentId: string; readonly field: string; readonly page?: number }
  /** Text the user pasted into a message (an email, an invoice): outside content, like a document. */
  | { readonly kind: "pasted"; readonly turnId: string }
  /** Since intent-v11: a value a tool returned to the model during `turnId` (any tool but document facts). */
  | { readonly kind: "tool"; readonly tool: string; readonly turnId: string }
  /**
   * The assistant's reading of a message that changes its own request (swap, split, cancel, same as).
   * Code could not check how the values were combined. `workedOut`: the value is not written anywhere.
   */
  | { readonly kind: "reading"; readonly turnId: string; readonly quote: string; readonly workedOut: boolean }
  /**
   * An amount compute_amount worked out during `turnId` from a formula the model wrote; code did the
   * maths. `formula` is what code read, with its result ("0.0003 × 10 = 0.003"). `quote` is the request
   * it was worked out for. Code checked that the formula starts from a value the user gave (or a tool
   * returned, `from`), not that the formula is what the user meant: the user ticks that.
   */
  | { readonly kind: "computed"; readonly turnId: string; readonly formula: string; readonly quote: string; readonly from: "user" | "tool" | "model" }
  /**
   * The user's whole balance of the asset (#299): the user's typed words asked for all of it ("send all my ETH to
   * Rahul": whole-balance.ts), and trusted code read the balance (`GroundContext.balance`) and worked out the amount.
   * `quote` is the request. Never a typed number, so a payment with it is never paid automatically (validation/automation.ts).
   */
  | { readonly kind: "balance"; readonly turnId: string; readonly quote: string }
  /**
   * Entered by the user in the app's own transfer form (Direct mode, issue #22), not proposed by the
   * model. Only the trusted page can create these; no intent-layer version produces them.
   */
  | { readonly kind: "form" }
  /**
   * MCP mode (`../intent/mcp.ts`): asked for by an assistant outside this page (Claude Code). The page
   * never saw the user's words, so nothing is checked against them. `contact`: the user's contact it named.
   */
  | { readonly kind: "assistant"; readonly contact?: string };

/** What the user has to do because of where a value came from. */
export type SourceDecision =
  /** The user chose this value. */
  | "ok"
  /** The value came from outside content; the user must tick a confirmation naming the source. */
  | "confirm"
  /** The value was not seen anywhere the user chose; the proposal is refused and the user is asked. */
  | "refuse";

export interface FieldProvenance {
  readonly field: IntentField;
  /** Every recorded place this exact value appeared. Empty: it appeared nowhere (the model produced it). */
  readonly sources: readonly ValueSource[];
  readonly decision: SourceDecision;
  /** One line for the review card, written by code (never model text). */
  readonly label: string;
}

/** A tick the user must give on the review card before Proceed is accepted. */
export interface FieldConfirmation {
  readonly field: IntentField;
  readonly prompt: string;
}

/** Why the layer asked instead of producing an intent. Codes are stable; the lab reports them. */
export type ClarificationCode =
  | "MISSING_VALUE"
  | "UNKNOWN_CONTACT"
  | "AMBIGUOUS_CONTACT"
  | "NOT_CHOSEN_BY_USER"
  | "CONFLICTS_WITH_USER"
  /** The transfer the user asked for already backs a proposal; a second one would pay twice. */
  | "ALREADY_PROPOSED"
  /** The user wrote the amount in a form with more than one reading ("0,055"); the layer does not guess. */
  | "AMOUNT_UNCLEAR"
  /**
   * intent-v13: the judge (a separate model call that reads the user's messages, typed and pasted) found no request for
   * this payment, or it no longer stands, or the judge could not run. The page asks the user with buttons.
   */
  | "NOT_ASKED"
  /**
   * The user gave the amount in a currency ETHPS does not pay in ("100 INR", #551). The page asks them to type it in US
   * dollars or ETH, or the exchange rate; it never offers currencies as choices.
   */
  | "OTHER_CURRENCY";

/**
 * One answer the page may offer as a button. Written by trusted code from the user's own text or address
 * book (similar-contacts.ts), never by the model.
 */
export interface ClarificationChoice {
  /** What the button says, e.g. "0.055 ETH". */
  readonly label: string;
  /** What the page sends as the user's reply when it is clicked. The layer reads it like typed text. */
  readonly reply: string;
  /** A suggested contact's address. Never shown. */
  readonly address?: string;
  /** This choice says to go ahead with the payment asked about (the Send button): the page may propose it then. */
  readonly proceed?: true;
}

export interface ClarificationReason {
  readonly field: IntentField;
  readonly code: ClarificationCode;
  /** The answers that settle the question, when the layer can list them. */
  readonly choices?: readonly ClarificationChoice[];
  /**
   * For the user, written by code in plain words: why the layer asks, or did not propose the payment (e.g. "You
   * pasted this request…"). The page shows it itself, whatever the model says. Never model text.
   */
  readonly why?: string;
}

export type GroundOutcome =
  | {
      readonly kind: "intent";
      readonly intent: TransferIntent;
      readonly recipientSource: "address_book" | "literal_address" | "ens";
      readonly recipientName?: string;
      readonly provenance: readonly FieldProvenance[];
      readonly confirmations: readonly FieldConfirmation[];
      /** The request this proposal stands for, as the layer tracks it: proposing it again is refused (see `IntentLayer.release`). */
      readonly claim?: string;
      /** intent-v13: the user's own message the judge cited as the request, as they typed it (shown on the card). */
      readonly asked?: string;
      /**
       * intent-v13: the message the judge cited as the request was only pasted text: that pasted text, cut short.
       * The card says the request was pasted, not typed.
       */
      readonly pastedRequest?: string;
      /**
       * intent-v13: a scheduled or recurring payment whose timing the user's typed words never asked for ("send rahul
       * 0.1" proposed as every day): the tick's text. Only MetaMask requests show it (a "timing" tick).
       */
      readonly timingTick?: string;
      /**
       * Set when the user asked for a dollar amount paid in ETH: the dollars, in cents, that the amount
       * was converted from at `GroundContext.ethUsd`. The ETH amount is in `intent`.
       */
      readonly usdCents?: string;
    }
  | {
      readonly kind: "clarification";
      readonly missing: readonly IntentField[];
      readonly questions: readonly string[];
      readonly reasons: readonly ClarificationReason[];
    }
  /** The arguments are well formed and name a token: resolve it with trusted code, then call again with `ctx.token`. */
  | { readonly kind: "needs_token"; readonly token: string }
  /** The arguments are a well-formed dollar amount: read the ETH/USD price with trusted code, then call again with `ctx.ethUsd`. */
  | { readonly kind: "needs_price"; readonly usdCents: string }
  /** The recipient is an ENS name (normalised): look it up with trusted code, then call again with `ctx.ens`. */
  | { readonly kind: "needs_ens"; readonly name: string }
  /**
   * The user asked to send their whole balance of `asset` to `recipient` (whole-balance.ts): read it with trusted code
   * (checked reads), then call again with `ctx.balance`.
   */
  | { readonly kind: "needs_balance"; readonly asset: BalanceAsset; readonly recipient: Address }
  /** intent-v13: ask the judge (`request`), then call again with its answer in `ctx.judge`. */
  | { readonly kind: "needs_judge"; readonly request: JudgeRequest }
  | { readonly kind: "invalid"; readonly code: AccessLayerErrorCode; readonly message: string; readonly details: readonly string[] };

/** One side of a swap, as trusted code resolved it from the app's token list (never as the model described it). */
export type SwapSide =
  | { readonly kind: "eth" }
  | { readonly kind: "token"; readonly address: Address; readonly decimals: number; readonly label: string };

/** A swap the model proposed, after trusted code resolved its assets and amount: what `groundSwap` checks. */
export interface SwapToGround {
  readonly pay: SwapSide;
  readonly receive: SwapSide;
  /** The side whose amount is exact: "pay" spends exactly `amountRaw`, "receive" gets exactly `amountRaw`. */
  readonly exact: "pay" | "receive";
  /** In the exact side's smallest unit. */
  readonly amountRaw: bigint;
  /**
   * The dollar amount (in cents) the user gave, when trusted code converted it to the ETH paid (`amountRaw`) at the
   * app's own price: the amount is then checked as these dollars against the user's words, as a transfer's (usd.ts).
   */
  readonly usdCents?: bigint;
}

/** What `groundSwap` answers: the swap with where its values came from, or a question, the judge or an error. */
export type SwapGroundOutcome =
  | {
      readonly kind: "intent";
      readonly provenance: readonly FieldProvenance[];
      readonly confirmations: readonly FieldConfirmation[];
      readonly claim?: string;
      /** The user's own message the judge cited as the request (shown on the card). */
      readonly asked?: string;
      /** The cited request was only pasted text, cut short. */
      readonly pastedRequest?: string;
    }
  | Extract<GroundOutcome, { kind: "clarification" | "needs_judge" | "invalid" }>;

/**
 * intent-v13: what the judge is shown. The user's messages as sent, typed words and pasted text with each pasted span
 * marked <pasted>…</pasted> (never documents, tool results or the assistant's replies), from the earliest one that
 * holds a value of this payment, and the payment as code describes it. The chat server hides private values in it,
 * pasted ones too, when the model is hosted.
 */
export interface JudgeRequest {
  /** The user's messages, oldest first, pasted spans marked <pasted>…</pasted> (origin.ts judgeText). */
  readonly messages: readonly string[];
  readonly proposal: PaymentJudgeProposal | SwapJudgeProposal;
}

/** A swap as the judge reads it: "exactly 0.1 ETH for USDC" (swap.ts). */
export interface SwapJudgeProposal {
  readonly swap: string;
  /** Written by code: where values came from when not from the typed messages. */
  readonly note?: string;
  /** A swap is made now, once. */
  readonly when?: undefined;
}

export interface PaymentJudgeProposal {
  /** As the user wrote it where they did (a contact's name, an address, an ENS name). */
  readonly recipient: string;
  /** The amount and its asset, e.g. "0.1 ETH" or "$10 (paid in ETH)". */
  readonly amount: string;
  /** Written by code: where values came from when not from the typed messages, e.g. a document. */
  readonly note?: string;
  /** Written by code: how and when it is paid, e.g. "every week, from … until …". Absent: now, once. */
  readonly when?: string;
}

/**
 * intent-v13: the judge asked whether the user asked to withdraw a waiting card (revoke_proposal). `withdraw` describes
 * it as the chat line does ("a transfer of 0.1 ETH to Rahul"); the chat server hides private values in it when hosted.
 */
export interface WithdrawJudgeRequest {
  readonly messages: readonly string[];
  readonly withdraw: string;
}

/** The judge's answer, as the provider returned it. Code reads the fields (`judgeSaysYes`); none is trusted alone. */
export interface JudgeAnswer {
  readonly asked_in_message?: number | null;
  readonly request_type?: string;
  readonly still_wanted?: boolean;
  readonly values_match?: boolean;
  readonly verdict?: string;
}

/** The ETH/USD price a dollar amount is converted at, read by trusted code (never from the model). */
export interface GroundPrice {
  /** Dollars per ETH, scaled by 10^decimals. */
  readonly answer: bigint;
  readonly decimals: number;
}

/** The token a proposal names, as trusted code resolved it (never as the model described it). */
export interface GroundToken {
  readonly address: Address;
  readonly listed: boolean;
  readonly decimals: number;
  /** The app's own label from the trusted token list. Absent for unlisted tokens: their contract symbol is untrusted. */
  readonly label?: string;
}

/** Whose balance `needs_balance` asks for: ETH, or a token contract trusted code already resolved (`GroundToken`). */
export type BalanceAsset = { readonly kind: "eth" } | { readonly kind: "token"; readonly address: Address };

/**
 * The user's whole balance of one asset, read by trusted code through the checked reads (never from the model or a
 * tool result), and the amount that leaves: the balance less what payments still waiting will spend and, for ETH, the
 * network fee kept back. All in the asset's smallest unit.
 */
export interface GroundBalance {
  readonly asset: BalanceAsset;
  readonly balance: bigint;
  /** What unmined payments of this asset from the account will still spend (their fees too, for ETH). */
  readonly pending: bigint;
  /** ETH only: kept back for this payment's network fee (an upper bound; what it does not use stays). 0 for a token. */
  readonly feeReserve: bigint;
  /** balance − pending − feeReserve; may be zero or less, which the layer refuses. */
  readonly amount: bigint;
}

/** An ENS name and the address trusted code read for it from the network's ENS registry (never from the model). */
export interface GroundEns {
  /** Normalised (ENSIP-15). */
  readonly name: string;
  readonly address: Address;
  /** The network's name, for the card ("Sepolia"): a name belongs to whoever registered it on that network. */
  readonly network: string;
}

export interface GroundContext {
  readonly addressBook: AddressBook;
  readonly configuredChainId: number;
  /** The network's own currency symbol (for example "SepoliaETH"); a `token` equal to it means ETH. */
  readonly nativeSymbol?: string;
  /** Set on the second call for a token proposal, after `needs_token`. */
  readonly token?: GroundToken;
  /** Set on the second call for a dollar amount, after `needs_price`. */
  readonly ethUsd?: GroundPrice;
  /** Set on the call after `needs_ens`: the name the recipient names, and its address. */
  readonly ens?: GroundEns;
  /** Set on the call after `needs_balance`: the balance trusted code read, and the amount it leaves. */
  readonly balance?: GroundBalance;
  /**
   * Whether a payment of a whole balance was already made from the user's message `turnId` (a card in any state but
   * refused by the checks): one request backs one such payment (whole-balance.ts). Absent: none was.
   */
  readonly wholeBalanceUsed?: (turnId: string) => boolean;
  /**
   * intent-v13: the turn of the user's message in which this chat's newest proposal for exactly this payment or swap
   * was made, when that proposal may already have paid (approved, with the wallet, sent, mined or reverted). `key` is
   * the proposal's claim without the message the judge cited (`v13|…` or `v13swap|…`). One request pays once: only a
   * message the user sent after that turn can ask for it again (origin.ts paidBefore, #493). Absent: none was.
   */
  readonly paidIn?: (key: string) => string | undefined;
  /** Labels on the app's trusted token list. A number written next to one is an amount of that token, never ETH. */
  readonly assetLabels?: readonly string[];
  /**
   * intent-v13: the judge's answer for this proposal, after `needs_judge`. "unavailable": the judge could not run
   * (no judge, the model failed); the layer then asks the user.
   */
  readonly judge?: JudgeAnswer | "unavailable";
  /** intent-v13: how and when the payment is made, when it is not one payment now (a recurring or scheduled one). */
  readonly when?: string;
  /** intent-v13: a scheduled ("later") or recurring ("repeat") payment: the card ticks a timing the user did not ask for. */
  readonly timing?: "later" | "repeat";
  /**
   * "propose" creates a reviewable proposal; "check" only reports. A version that counts transfers
   * (one proposal per transfer the user asked for) counts only proposals. "prepare" goes as far as "propose" up to
   * the judge (intent-v13 `needs_judge`) but counts nothing: the page asks the judge about several payments at once
   * first (TransferChecks.primeJudges), then proposes each.
   */
  readonly purpose?: "check" | "propose" | "prepare";
}

/** One part of a user message, by where it came from. Pasted text is outside content. */
export interface MessagePart {
  readonly text: string;
  readonly origin: "typed" | "pasted";
}

export const MAX_INTENT_DOCUMENTS = 3;

/** Visible page text fetched by the trusted page for local payment checks. */
export interface IntentDocument {
  readonly documentId: string;
  readonly pages: readonly { readonly page: number; readonly text: string }[];
}

/** What the chat loop needs: it reports what reached the model, and forgets blocked turns. */
export interface IntentObserver {
  /**
   * The user's own message, captured by the trusted page before the model sees it. `parts`, when the
   * page knows them, says which text was typed and which was pasted; without it everything is typed.
   */
  observeUserMessage(turnId: string, text: string, parts?: readonly MessagePart[]): void;
  /**
   * A tool result the trusted registry returned to the model during `turnId` (the `{ ok, result }`
   * envelope). `argumentsJson`: the call's arguments as the registry received them (real values, after
   * the chat server put the placeholders back). compute_amount's formula is read from them.
   */
  observeToolResult(turnId: string, tool: string, toolResult: unknown, argumentsJson?: string): void;
  /** Forget everything recorded for a turn (used when a guardrail blocked the turn). */
  forgetTurn(turnId: string): void;
  /**
   * How many payment requests the user's message `turnId` makes ("0.001 ETH to Asha and 0.002 ETH to Ben": 2), as the
   * last transfer check read it. While the turn has made fewer transfer cards, the page tells the model to propose the
   * rest and keeps the turn open (chat-loop.ts, #554). Optional; intent-v13 has it.
   */
  requestsIn?(turnId: string): number;
}

export interface IntentLayer extends IntentObserver {
  /** Version tag, e.g. "intent-v12". Shown on every review so results are traceable to a version. */
  readonly version: string;
  /**
   * Forget everything recorded so far. The page calls it when the user starts, opens or deletes a
   * chat, so values from a conversation the user left never count as chosen in another one.
   */
  reset(): void;
  /** Replace the current chat's recent document evidence before evaluating a proposal. */
  setDocuments?(documents: readonly IntentDocument[]): void;
  /**
   * Turns untrusted `propose_transfer` / `check_transfer` arguments into an intent, a question, or an
   * error. A token proposal takes two calls: `needs_token` first, then again with `ctx.token`; an ENS
   * recipient likewise (`needs_ens`, then `ctx.ens`).
   */
  groundTransfer(args: unknown, ctx: GroundContext): GroundOutcome;
  /**
   * Checks a swap the model proposed, after trusted code resolved its assets and amount: each value against where
   * it appears in the chat, then (intent-v13) the judge on whether the user asked for this swap. Like transfers,
   * `needs_judge` first, then again with `ctx.judge`.
   */
  groundSwap(swap: SwapToGround, ctx: GroundContext): SwapGroundOutcome;
  /**
   * The proposal made for `claim` was refused by the checks (a budget, the balance, a limit), so no card
   * stands for that request: it may be proposed again without counting as a second payment.
   * Optional; without it a refused proposal keeps its request used.
   */
  release?(claim: string): void;
  /**
   * The turn of the user's latest message: the message the named-contact check reads (checks.ts
   * recipient_named_contact). Optional; without it no address counts as typed in that message.
   */
  latestUserTurn?(): string | undefined;
  /**
   * The user's message of `turnId`, typed and pasted parts in order. The named-contact check also reads the messages
   * a recipient came from, so a contact named there still counts when the user only says "yes" later (AU-004).
   * Optional; without it only the latest message is read.
   */
  userMessageText?(turnId: string): string | undefined;
  /**
   * A card of the latest observed turn stands for `claim`, so that request is not proposed again. The page
   * calls it when it rebuilds a reopened chat's record from its saved entries. Optional, like `release`.
   */
  markUsed?(claim: string): void;
  /**
   * Whether `text` names an address or amount found in text the user pasted, or in a document they shared, in this
   * chat. The page asks it for an answer the user clicked on the assistant's own question: such an answer goes as
   * pasted, so the value keeps its outside source. Optional; intent-v13 has it.
   */
  outsideSourced?(text: string, ctx: Pick<GroundContext, "addressBook" | "nativeSymbol" | "assetLabels">): boolean;
}
