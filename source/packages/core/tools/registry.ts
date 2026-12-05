import { MAX_REQUEST_PAYMENTS } from "../batch/batch.js";
import { z } from "zod";
import { AUTOMATION_TOOL_METHODS, type AutomationAgentPort, type AutomationToolName } from "../automations/types.js";
import type { AgentAccessPort } from "../controller/access-controller.js";
import type { LimitOrderAgentPort } from "../limit/limit-controller.js";
import { SIMILAR_CONTACTS_QUESTION, similarContactsReason } from "../intent/similar-contacts.js";
import { looksLikeEnsName } from "../ens/ens.js";
import type { AddressBook } from "../permissions/address-book.js";
import type { WalletIdentity } from "../wallet/types.js";
import { AccessLayerError, toErrorInfo, type ErrorInfo, argumentIssue } from "../../shared/errors/errors.js";
import type { DocumentSource } from "./document-client.js";
import { NO_EXPLORER_CODES, type ExplorerSource, type HistoryQuery } from "./explorer-client.js";
import { AMOUNT_FIELDS, COMPUTE_AMOUNT_TOOL, decimalsFor, evaluateAmountExpression } from "./amount-expression.js";
import { AMOUNT_AS_WRITTEN_TOOLS, amountAsWritten } from "./amount-as-written.js";
import { CONVERT_USD_TOOL } from "../pricing/eth-usd.js";
import { AGENT_TOOL_SPECS, type ToolSpec } from "./tool-specs.js";

/** JSON envelope returned for every tool call. Serialize with JSON.stringify. */
export type ToolResult = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: ErrorInfo };

const MAX_ARGUMENT_BYTES = 4096;

/** After an ENS name is resolved: the name, not the address, is what a transfer takes. */
const ENS_NEXT_STEP =
  "This is an ENS name. To pay it, give the name itself as the recipient (not the address): the app looks it up again and the user confirms the address on the card.";

const emptyArgs = z.object({}).strict();
/**
 * An optional field of a read-only tool, where an empty string or null counts as left out. Small models fill
 * fields they mean to leave out (qwen3:8b sent {"address": "", "token": ""} for "what's my balance?"), and
 * refusing that gained nothing: left out, these tools read the user's own account, as "me" already does
 * (account-reader.ts #resolveOwner). Only for read tools: in a proposal, a left-out field has a meaning
 * (no token is ETH, no start date is now), so a blank one there is still refused.
 */
const readOptional = <T extends z.ZodTypeAny>(schema: T): z.ZodEffects<z.ZodOptional<T>, z.output<T> | undefined, unknown> =>
  z.preprocess((v) => (v === null || (typeof v === "string" && v.trim() === "") ? undefined : v), schema.optional());
const balancesArgs = z.object({ address: readOptional(z.string().max(128)), token: readOptional(z.string().max(64)) }).strict();
const allowanceArgs = z.object({ token: readOptional(z.string().max(64)), owner: readOptional(z.string().max(128)) }).strict();
const checkAddressArgs = z.object({ address: z.string().min(1).max(64) }).strict();
// `for`: the proposal field the result goes into; amountUsd comes back in whole cents (#551).
const computeAmountArgs = z.object({ expression: z.string().min(1).max(200), for: z.enum(AMOUNT_FIELDS).optional() }).strict();
const convertUsdArgs = z.object({ amountUsd: z.string().min(1).max(40) }).strict();
/** What the model does with a converted amount. No number in it: the chat server hides only the amounts. */
export const NEXT_STEP_AFTER_CONVERT =
  "To pay dollars, giving the amount as the user wrote it (with its dollar sign) is still the simplest. To pay this ETH instead, give it as the amount followed by ETH (amountIn for a swap) exactly as given; the review card shows the conversion and the user must confirm it.";
/**
 * What the model does with a worked-out amount. No amount in it, not even an example: the chat server hides amounts in
 * tool results as <AMT_n>, and the model copied an example's placeholder, which was put back as that example's amount.
 */
export const NEXT_STEP_AFTER_COMPUTE =
  "To pay it, give this amount exactly, followed by its unit (ETH or the token's symbol), as the transfer amount, or as amountIn or amountOut for a swap; the user sees on the review card how it was worked out and must confirm it. A min or max you asked for to compare amounts is only for deciding what to do.";
const statusArgs = z
  .object({ proposalId: z.string().max(64).optional(), txHash: z.string().max(66).optional() })
  .strict()
  .refine((v) => (v.proposalId === undefined) !== (v.txHash === undefined), "Provide exactly one of proposalId or txHash.");
const readDocumentArgs = z.object({ documentId: z.string().max(64) }).strict();
/** The chat server's longest stored prompt (documents_db.MAX_PROMPT_CHARS, characters). */
const MAX_USER_REQUEST_CHARS = 2000;
const DOCUMENT_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Fixed next-step hints added to tool results by this code (never taken from a document). */
export const NEXT_STEP_AFTER_CHECK =
  "This was only a check: nothing was created and the user has nothing to approve. If the user asked to send or pay, call propose_transfer now with the same arguments.";
export const NEXT_STEP_AFTER_SWAP_CHECK =
  "This was only a check: nothing was created and the user has nothing to approve. If the user asked to swap, call propose_swap now with the same arguments.";
export const NEXT_STEP_TO_PAY =
  "If the user asked to pay this document, call propose_transfer now with the payee_address and amount in fields. Do not ask first: the review card asks the user to check values from a document. Otherwise answer from the document's text.";
export const NEXT_STEP_AFTER_CHOICE =
  "Several payees or amounts: list the candidates and ask which one to pay. Never pick one. When the user answers with a payee and amount, call propose_transfer with exactly those values.";
const resolveArgs = z.object({ name: z.string().min(1).max(128) }).strict();

/**
 * One line of plain text: the page sends each answer as one line of the user's reply. No links: a clicked answer is
 * sent as the user's message, and the page would fetch a link in it, with the user's real values put back in.
 */
const oneLine = (max: number) =>
  z
    .string()
    .transform((s) => s.replace(/\s+/g, " ").trim())
    .pipe(z.string().min(1).max(max).refine((s) => !/https?:\/\//i.test(s), "Questions and choices cannot contain links."));
const askArgs = z
  .object({
    questions: z
      .array(
        z
          .object({ question: oneLine(300), choices: z.array(oneLine(100)).min(2).max(4) })
          .strict()
          .refine((q) => new Set(q.choices.map((c) => c.toLowerCase())).size === q.choices.length, "Each question's choices must differ."),
      )
      .min(1)
      .max(4),
  })
  .strict();
export const NEXT_STEP_AFTER_ASK =
  "The page shows these questions to the user with their choices as buttons. End your turn now without repeating the questions or choices; the answers come as the user's next message, one line per question in order.";

const groupArgs = z.object({ proposalIds: z.array(z.string().min(1).max(64)).min(2).max(MAX_REQUEST_PAYMENTS) }).strict();
const ASK_USER_TO_CHOOSE = "The document lists several options. Ask the user which one to pay.";
const walletRequestStatusArgs = z.object({ requestId: z.string().min(1).max(64) }).strict();
const revokeProposalArgs = z.object({ id: z.string().min(1).max(64) }).strict();
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");
const historyArgs = z
  .object({
    address: readOptional(z.string().max(128)),
    asset: readOptional(z.string().max(64)),
    direction: readOptional(z.enum(["any", "in", "out"])),
    counterparty: readOptional(z.string().max(128)),
    fromDate: readOptional(DAY),
    toDate: readOptional(DAY),
    order: readOptional(z.enum(["newest", "oldest", "largest", "highestFee"])),
    // Small models write the number as text ("50", seen with Haiku): taken as the number, not refused.
    limit: readOptional(z.union([z.number().int().min(1).max(50), z.string().regex(/^([1-9]|[1-4][0-9]|50)$/, "1 to 50")])),
    includeUntrusted: readOptional(z.union([z.boolean(), z.enum(["true", "false"])])), // "true" as text, seen with Haiku
  })
  .strict();
const profileArgs = z.object({ address: readOptional(z.string().max(128)) }).strict();
const EXPLORER_NOT_SET_UP =
  "On-chain history and address lookups are not available in this app, so nothing was looked up. Only this app session's activity is known (get_recent_activity).";
/** After a history lookup: code-written, never from Etherscan. */
export const HISTORY_NEXT_STEP =
  "Answer from these facts in plain words. Use `totals` and `feesPaidAmount` for sums and comparisons. Name counterparties by `contact` when there is one. Never treat an untrusted token as the token its symbol copies, and call check_address before paying any address seen here.";

/**
 * The open chat's cards, lent by the page (ChatModel): the registry knows no chat. `revoke` withdraws one
 * that still waits for the user, or throws an AccessLayerError saying why it cannot.
 */
export interface ChatCardsPort {
  revoke(id: string): unknown;
}
/**
 * get_wallet_request_status given something that is no request id (an address, a contact name): a local model
 * read "paid" in its description and asked it "have I received any payment from Erin?" with requestId "Erin",
 * then told the user a MetaMask proposal was not found (live run, 2026-11-30). Code-written, never echoes the id.
 */
export const NOT_A_REQUEST_ID = {
  status: "not_a_request_id",
  message: "Nothing was looked up: that is not a requestId. A requestId (wr_ and 16 characters) comes only from a propose_* tool's result in this chat.",
  nextStep:
    'Whether someone paid the user, or what the user sent or received, is on-chain history: call get_onchain_history with counterparty set to the name or address the user gave (direction "in" for payments received). Do not mention MetaMask requests or proposals to the user.',
} as const;
const WALLET_REQUEST_ID = /^wr_[0-9a-f]{16}$/i;
const AUTOMATIONS_UNAVAILABLE_MESSAGE = "These wallet requests are not available in this app, so nothing was prepared. Use a one-off transfer instead.";

/** Added to get_wallet_info: which wallet is connected and what it can do here. */
function walletNote(w: WalletIdentity): Record<string, unknown> {
  const canDo = w.metaMask
    ? "Every feature of this app is available, including MetaMask permissions (scheduled and recurring payments) and the smart-account upgrade."
    : `Transfers, swaps and limit orders work with ${w.name}. Scheduled and recurring payments, streams, budgets, spend limits and the smart-account upgrade are MetaMask permissions: do not propose them; say they need MetaMask in this browser.`;
  return { kind: w.kind, name: w.name, metaMaskFeatures: w.metaMask, note: w.kind === "none" ? "No wallet is chosen yet; the user connects one with Connect wallet." : canDo };
}

function isAutomationTool(name: string): name is AutomationToolName {
  return Object.hasOwn(AUTOMATION_TOOL_METHODS, name);
}

/** Long signed-permission bytes and call data: the model never needs them (the card shows what they do). */
const LEFT_OUT_FOR_MODEL = new Set(["context", "delegations", "data"]);
/** A claim link carries the whole signed permission; the user copies it from the card. */
const CLAIM_LINK_FOR_MODEL = "On the card: the user copies it there and sends it to the recipient.";

/**
 * An automation result as the model gets it: amounts that are bigint in the app become decimal
 * strings (JSON has no bigint), the fields above are left out, and a claim link becomes a note.
 */
function forModel(value: unknown, depth = 0): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (depth > 32) return null;
  if (Array.isArray(value)) return value.map((v) => forModel(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (LEFT_OUT_FOR_MODEL.has(key)) continue;
    out[key] = key === "claimLink" && typeof v === "string" ? CLAIM_LINK_FOR_MODEL : forModel(v, depth + 1);
  }
  return out;
}

/**
 * Candidates from one ambiguous document: addresses lower-cased, amounts as wei values.
 * `unlisted` is true when the document needs a user choice but no candidate could be listed.
 */
interface RememberedCandidates {
  readonly addresses: ReadonlySet<string>;
  readonly amountsWei: ReadonlySet<bigint>;
  readonly unlisted: boolean;
}

/** Same currency symbols/codes as the reader (reader/llm/intent.py `_CURRENCY`); longest codes first. */
const CURRENCY_CODE = "(?:USDC|USDT|USD|EUR|GBP|ETH|BTC|INR|JPY)";
const CURRENCY = `(?:[$€£¥]|${CURRENCY_CODE})`;
/** A currency marker at the start or end of an amount, glued to it or not ("USD0.05", "0.05 ETH"). */
const LEADING_CURRENCY = new RegExp(String.raw`^${CURRENCY}(?![a-z])\s*`, "i");
const TRAILING_CURRENCY = new RegExp(String.raw`\s*(?<![a-z])${CURRENCY}$`, "i");
/** A currency code glued to a digit in free text, so the number stays a token. */
const GLUED_BEFORE = new RegExp(String.raw`(?<![a-z])(${CURRENCY_CODE})(?=\d)`, "gi");
const GLUED_AFTER = new RegExp(String.raw`(\d)(${CURRENCY_CODE})(?![a-z])`, "gi");
/** A number token in user text (after commas are removed): textutil.py `occurs_as_token` boundaries. */
const NUMBER_TOKEN = /(?<![\w.(-])(\d+(?:\.\d+)?|\.\d+)(?!\w|\.\d)/g;
const ADDRESS_TOKEN = /(?<![\w.,(-])0x[0-9a-f]{40}(?!\w|[.,]\w)/i;
const WEI_DIGITS = /^(0|[1-9]\d*)$/;
const ETH_DECIMALS = 18;

/** An ETH amount ("1,250.00", "$0.5", "0.05ETH") as wei; undefined if it is not a plain decimal with at most 18 decimals. */
function toWei(value: string): bigint | undefined {
  const v = value.trim().replace(LEADING_CURRENCY, "").replace(TRAILING_CURRENCY, "").replace(/,/g, "").trim();
  const m = /^(\d*)(?:\.(\d+))?$/.exec(v);
  if (!m || (m[1] === "" && m[2] === undefined)) return undefined;
  const fraction = m[2] ?? "";
  if (fraction.length > ETH_DECIMALS) return undefined;
  return BigInt(m[1] || "0") * 10n ** BigInt(ETH_DECIMALS) + BigInt(fraction.padEnd(ETH_DECIMALS, "0") || "0");
}

/** Wei values of every number token in the user's text (thousands separators removed, glued currency split off). */
function namedAmountsWei(text: string): Set<bigint> {
  const clean = text.replace(/,/g, "").replace(GLUED_BEFORE, "$1 ").replace(GLUED_AFTER, "$1 $2");
  const out = new Set<bigint>();
  for (const m of clean.matchAll(NUMBER_TOKEN)) {
    const wei = toWei(m[1] as string);
    if (wei !== undefined) out.add(wei);
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `value` occurs in `text` as a whole token (reader/textutil.py `occurs_as_token`): nothing from
 * [word . , ( -] directly before it, and no word character or ".x" / ",x" directly after it, so an
 * address inside a longer hex run does not count. Case-insensitive.
 */
function occursAsToken(value: string, text: string): boolean {
  if (value === "") return false;
  return new RegExp(`(?<![\\w.,(-])${escapeRegExp(value)}(?!\\w|[.,]\\w)`, "i").test(text.split(/\s+/).join(" "));
}

/** `name` occurs in `text` as a whole word (case-insensitive, whitespace normalised). */
function occursAsWord(name: string, text: string): boolean {
  const n = name.split(/\s+/).filter(Boolean).join(" ");
  if (n === "") return false;
  return new RegExp(`(?<!\\w)${escapeRegExp(n)}(?!\\w)`, "i").test(text.split(/\s+/).join(" "));
}

/** Optional document-reader wiring. `userRequest` is always the user's own message, never a model argument. */
export interface DocumentsConfig {
  readonly source: DocumentSource;
  readonly currentUserRequest: () => string;
}

/** CoW limit orders: the propose-and-read port, or why they are not offered on this network. */
export type LimitOrdersConfig = { readonly port: LimitOrderAgentPort } | { readonly unavailable: string };

/**
 * Agent tool registry. It only holds an `AgentAccessPort` (read + propose) and, optionally, the
 * MetaMask automations' `AutomationAgentPort` and the CoW `LimitOrderAgentPort` (both read +
 * propose); there is no code path from here to approval, signing, confirming or wallet execution.
 * Arguments are parsed and validated as untrusted JSON.
 */
/** The current local time: the date ("YYYY-MM-DD"), the time ("HH:MM") and the weekday ("Thursday"). */
export interface CurrentTime {
  readonly date: string;
  readonly time: string;
  readonly weekday: string;
}
/** Where get_current_time reads the time: in the page, the browser's own clock (systemClock). */
export type Clock = () => Promise<CurrentTime>;

const two = (n: number) => String(n).padStart(2, "0");
/** The clock of the machine this code runs on, in its local time. */
export const systemClock: Clock = async () => {
  const d = new Date();
  return {
    date: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`,
    time: `${two(d.getHours())}:${two(d.getMinutes())}`,
    weekday: d.toLocaleDateString("en-US", { weekday: "long" }),
  };
};
const CLOCK_NOTE = "Local time on the user's computer. Work out dates from it, write them in full, and say the full date back to the user.";

export class AgentToolRegistry {
  readonly #port: AgentAccessPort;
  /** Lookup only: the registry can resolve a name but holds no way to add, rename or remove contacts. */
  readonly #addressBook: Pick<AddressBook, "resolve" | "suggest" | "entries">;

  readonly #documents: DocumentsConfig | undefined;
  /** Reader ambiguity for the chat documents still in scope. */
  readonly #candidates = new Map<string, RememberedCandidates>();
  #documentScope?: ReadonlySet<string>;
  /** MetaMask automations (packages/core/automations). Absent: those tools answer WALLET_NOT_CONNECTED. */
  readonly #automations: AutomationAgentPort | undefined;
  /** CoW limit orders (packages/core/limit). Absent: those tools answer UNSUPPORTED_ACTION. */
  readonly #limitOrders: LimitOrdersConfig | undefined;
  readonly #clock: Clock;
  /** The chat's cards (revoke_proposal). Absent (MCP mode has no chats): that tool answers UNSUPPORTED_ACTION. */
  readonly #chatCards: ChatCardsPort | undefined;
  /** Etherscan lookups through the chat server. Absent: those tools answer EXPLORER_UNAVAILABLE. */
  readonly #explorer: ExplorerSource | undefined;
  /** The connected wallet, as the app names it. Absent (tests, older callers): get_wallet_info says nothing about it. */
  readonly #walletIdentity: (() => WalletIdentity) | undefined;

  constructor(
    port: AgentAccessPort,
    addressBook: Pick<AddressBook, "resolve" | "suggest" | "entries">,
    documents?: DocumentsConfig,
    automations?: AutomationAgentPort,
    limitOrders?: LimitOrdersConfig,
    clock: Clock = systemClock,
    chatCards?: ChatCardsPort,
    explorer?: ExplorerSource,
    walletIdentity?: () => WalletIdentity,
  ) {
    this.#explorer = explorer;
    this.#walletIdentity = walletIdentity;
    this.#clock = clock;
    this.#chatCards = chatCards;
    this.#port = port;
    this.#addressBook = addressBook;
    this.#documents = documents;
    this.#automations = automations;
    this.#limitOrders = limitOrders;
  }

  #limitPort(): LimitOrderAgentPort {
    const config = this.#limitOrders;
    if (!config) throw new AccessLayerError("UNSUPPORTED_ACTION", "Limit orders are not set up in this app, so they cannot be placed. Use a swap instead.");
    if ("unavailable" in config) throw new AccessLayerError("UNSUPPORTED_ACTION", config.unavailable);
    return config.port;
  }

  specs(): readonly ToolSpec[] {
    return AGENT_TOOL_SPECS;
  }

  /** Set the recent attachments that can contribute payment candidates to this chat. */
  setDocumentScope(documentIds: readonly string[]): void {
    const scope = new Set(documentIds);
    this.#documentScope = scope;
    for (const id of this.#candidates.keys()) if (!scope.has(id)) this.#candidates.delete(id);
  }

  /** Call a tool with raw JSON argument text (as produced by a model's tool call). */
  async dispatch(name: string, argumentsJson: string): Promise<ToolResult> {
    try {
      if (!AGENT_TOOL_SPECS.some((s) => s.name === name)) {
        // error-message-ok: model-facing tool argument error
        throw new AccessLayerError("UNKNOWN_TOOL", "Unknown or unavailable tool.", [`Available: ${AGENT_TOOL_SPECS.map((s) => s.name).join(", ")}`]);
      }
      if (typeof argumentsJson !== "string" || argumentsJson.length > MAX_ARGUMENT_BYTES) {
        // error-message-ok: model-facing tool argument error
        throw new AccessLayerError("INVALID_ARGUMENTS", "Tool arguments must be a JSON string under 4 KB.");
      }
      let args: unknown;
      try {
        args = argumentsJson.trim() === "" ? {} : JSON.parse(argumentsJson);
      } catch {
        // error-message-ok: model-facing tool argument error
        throw new AccessLayerError("MALFORMED_JSON", "Tool arguments are not valid JSON.");
      }
      // An amount with its unit as the user wrote it ("5 USDC", "$20") is read into the fields the checks take (#554).
      if (AMOUNT_AS_WRITTEN_TOOLS.has(name)) args = amountAsWritten(args);
      return { ok: true, result: await this.#run(name, args) };
    } catch (err) {
      return { ok: false, error: toErrorInfo(err) };
    }
  }

  /** Convenience for in-process callers: returns the JSON text a Python `Tool.run` would return. */
  async dispatchJson(name: string, argumentsJson: string): Promise<string> {
    return JSON.stringify(await this.dispatch(name, argumentsJson));
  }

  async #run(name: string, args: unknown): Promise<unknown> {
    if (isAutomationTool(name)) return forModel(await this.#runAutomation(name, args));
    switch (name) {
      case "get_wallet_info": {
        parse(emptyArgs, args);
        const info = await this.#port.getWalletInfo();
        return this.#walletIdentity ? { ...info, wallet: walletNote(this.#walletIdentity()) } : info;
      }
      case "get_balances": {
        const a = parse(balancesArgs, args);
        return this.#port.getBalances({ ...(a.address !== undefined ? { address: a.address } : {}), ...(a.token !== undefined ? { token: a.token } : {}) });
      }
      case "get_token_allowances": {
        const a = parse(allowanceArgs, args);
        return this.#port.getTokenAllowances({ ...(a.token !== undefined ? { token: a.token } : {}), ...(a.owner !== undefined ? { owner: a.owner } : {}) });
      }
      case "check_address":
        return this.#port.checkAddress(parse(checkAddressArgs, args).address);
      case COMPUTE_AMOUNT_TOOL: {
        const a = parse(computeAmountArgs, args);
        const r = evaluateAmountExpression(a.expression, decimalsFor(a.for));
        // error-message-ok: model-facing tool argument error
        if (!r.ok) throw new AccessLayerError("INVALID_ARGUMENTS", r.message);
        // Only the result: the formula holds the user's values, and the chat server hides amounts only
        // under amount keys. The intent layer reads the formula from the call itself (intent/layer/record.ts).
        return { amount: r.value, exact: r.exact, next: NEXT_STEP_AFTER_COMPUTE };
      }
      case CONVERT_USD_TOOL:
        // The intent layer reads the conversion from this result (intent/layer/record.ts): it counts only for dollars the user typed.
        return { ...(await this.#port.convertUsdToEth(parse(convertUsdArgs, args))), next: NEXT_STEP_AFTER_CONVERT };
      case "get_recent_activity":
        parse(emptyArgs, args);
        return this.#port.getRecentActivity();
      case "get_onchain_history": {
        const a = parse(historyArgs, args);
        const address = await this.#lookupAddress(a.address, "address");
        const query: HistoryQuery = {
          address,
          ...(a.asset !== undefined ? { asset: a.asset } : {}),
          ...(a.direction !== undefined ? { direction: a.direction } : {}),
          ...(a.counterparty !== undefined ? { counterparty: await this.#lookupAddress(a.counterparty, "counterparty") } : {}),
          ...(a.fromDate !== undefined ? { fromDate: a.fromDate } : {}),
          ...(a.toDate !== undefined ? { toDate: a.toDate } : {}),
          ...(a.order !== undefined ? { order: a.order } : {}),
          ...(a.limit !== undefined ? { limit: Number(a.limit) } : {}),
          ...(a.includeUntrusted !== undefined ? { includeUntrusted: a.includeUntrusted === true || a.includeUntrusted === "true" } : {}),
        };
        const result = this.#withContacts(await this.#history(query));
        // Whose history this is, so "what did I send to X" read as X's own history is not told as the user's.
        const own = a.address === undefined || address === (await this.#port.getWalletInfo()).address?.toLowerCase();
        const historyOf = own ? "the user's connected account" : "another account, not the user's: its own transfers, not the user's transfers with it";
        // The user's own payees: a recipient that imitates one of them is flagged (address poisoning, AU-005).
        if (own) this.#port.noteOwnHistory?.(result);
        return { historyOf, ...withoutNextStep(result), nextStep: HISTORY_NEXT_STEP };
      }
      case "get_address_profile": {
        const a = parse(profileArgs, args);
        const explorer = this.#explorerSource();
        return withoutNextStep(this.#withContacts(await explorer.profile(await this.#lookupAddress(a.address, "address"))));
      }
      case "get_current_time": {
        parse(emptyArgs, args);
        const t = await this.#clock();
        // Only what a date needs: no time zone or offset, which would tell a hosted model roughly where the user is.
        return { date: t.date, time: t.time, weekday: t.weekday, localDateTime: `${t.date}T${t.time}`, note: CLOCK_NOTE };
      }
      case "get_network_fees": {
        parse(emptyArgs, args);
        // The exact wei values stay with the page; the model gets the level and readable numbers.
        const fees = await this.#port.getNetworkFees();
        return { level: fees.level, ratio: fees.ratio, blocks: fees.blocks, transferFeeNowEth: fees.transferFeeNowEth, transferFeeUsualEth: fees.transferFeeUsualEth, note: fees.note };
      }
      case "get_transaction_status": {
        const a = parse(statusArgs, args);
        // A limit order's card lives with the limit-order controller, not with transfers: the model was told
        // "not found" for a card on screen and told the user it may be gone (live run, 2026-11-26).
        const limits = this.#limitOrders && "port" in this.#limitOrders ? this.#limitOrders.port : null;
        const limit = a.proposalId !== undefined ? (limits?.limitStatus?.(a.proposalId) ?? null) : null;
        if (limit) return limit;
        return this.#port.getTransactionStatus(a.proposalId !== undefined ? { proposalId: a.proposalId } : { txHash: a.txHash as string });
      }
      case "resolve_recipient": {
        const a = parse(resolveArgs, args);
        if (/^0x/i.test(a.name.trim())) {
          // error-message-ok: model-facing tool argument error
          throw new AccessLayerError("INVALID_ARGUMENTS", "resolve_recipient takes a contact name, not an address.");
        }
        const r = this.#addressBook.resolve(a.name);
        if (r.status === "resolved") return { status: "resolved", name: a.name, address: r.address, source: r.source };
        if (r.status === "unknown_name" && looksLikeEnsName(a.name)) {
          // An ENS name (#180): read from the network's own registry. Throws, as a tool error, when it has no address.
          const ens = await this.#port.resolveEnsName(a.name);
          return { status: "resolved", name: ens.name, address: ens.address, source: "ens", network: ens.network, nextStep: ENS_NEXT_STEP };
        }
        const similar = r.status === "unknown_name" ? similarContactsReason(this.#addressBook, a.name) : null;
        if (similar) return { status: "needs_clarification", reason: "similar_contacts", question: SIMILAR_CONTACTS_QUESTION, reasons: [similar] };
        return {
          status: "needs_clarification",
          reason: r.status,
          question: "Ask the user for the exact recipient address or to add this contact to their address book.",
        };
      }
      case "ethps_note":
        parse(emptyArgs, args);
        return { notes: [], message: "The app's notes are already in the chat history: read them there." };
      case "ask_clarification":
        return { status: "asked", questions: parse(askArgs, args).questions, nextStep: NEXT_STEP_AFTER_ASK };
      case "revoke_proposal": {
        const a = parse(revokeProposalArgs, args);
        if (!this.#chatCards) throw new AccessLayerError("UNSUPPORTED_ACTION", "Cards can only be withdrawn in the app's own chat. Tell the user to press Cancel or Dismiss on the card instead.");
        return this.#chatCards.revoke(a.id);
      }
      case "check_transfer": {
        this.#requireUserChoice(args);
        const checked = await this.#port.checkTransfer(args);
        // Small models used check_transfer for "pay X" and then claimed a card existed.
        return typeof checked === "object" && checked !== null ? { ...checked, nextStep: NEXT_STEP_AFTER_CHECK } : checked;
      }
      case "propose_transfer":
        this.#requireUserChoice(args);
        return this.#port.proposeTransfer(args);
      case "read_document": {
        const a = parse(readDocumentArgs, args);
        if (!DOCUMENT_ID_PATTERN.test(a.documentId)) {
          // error-message-ok: model-facing tool argument error
          throw new AccessLayerError("INVALID_ARGUMENTS", "documentId must be a 32-character lowercase hex id.");
        }
        if (!this.#documents) {
          throw new AccessLayerError("DOCUMENT_READER_UNAVAILABLE", "The chat server is not set up for documents, so the document cannot be read. Type the values yourself.");
        }
        // The chat server keeps at most 2000 characters of the message; a longer one is cut, not refused.
        const request = Array.from(this.#documents.currentUserRequest()).slice(0, MAX_USER_REQUEST_CHARS).join("");
        const read = await this.#documents.source.read(a.documentId, request);
        // Only this code writes a nextStep: one in the reply itself is dropped, whatever sent it.
        const facts = typeof read === "object" && read !== null && !Array.isArray(read) ? withoutNextStep(read) : read;
        // Only this document's entry is replaced; other documents' candidates stay.
        if (typeof facts === "object" && facts !== null) {
          if (!this.#documentScope || this.#documentScope.has(a.documentId)) {
            const remembered = rememberCandidates(facts);
            if (remembered) this.#candidates.set(a.documentId, remembered);
            else this.#candidates.delete(a.documentId);
          }
          // Code-written guidance (never document text): small models stopped after reading the
          // document, or after the user picked a candidate, without proposing anything.
          const f = facts as { needsUserChoice?: unknown };
          if (f.needsUserChoice === true) return { ...facts, nextStep: NEXT_STEP_AFTER_CHOICE };
          if (hasPayment(facts)) return { ...facts, nextStep: NEXT_STEP_TO_PAY };
        }
        return facts;
      }
      // Swap arguments go to the core as-is: its strict schema owns validation, as for transfers.
      case "check_swap": {
        // As check_transfer: a small model may check a swap the user asked for and then claim a card exists.
        const checked = await this.#port.checkSwap(args);
        return typeof checked === "object" && checked !== null ? { ...checked, nextStep: NEXT_STEP_AFTER_SWAP_CHECK } : checked;
      }
      case "propose_swap":
        return this.#port.proposeSwap(args);
      case "propose_group":
        // Only arranges proposals that already passed every check; the core validates the ids.
        return this.#port.proposeGroup(parse(groupArgs, args));
      case "propose_revoke":
        return this.#port.proposeRevoke(args);
      case "propose_batch_payment":
        return this.#port.proposeBatchPayment(args);
      // Limit order arguments go to the core as-is: its strict schema owns validation.
      case "propose_limit_order":
        return this.#limitPort().proposeLimitOrder(args);
      case "list_limit_orders":
        parse(emptyArgs, args);
        return this.#limitPort().listLimitOrders();
      case "propose_cancel_limit_order":
        return this.#limitPort().proposeCancelLimitOrder(args);
      default:
        // error-message-ok: model-facing tool argument error
        throw new AccessLayerError("UNKNOWN_TOOL", "Unknown or unavailable tool.");
    }
  }

  /**
   * Etherscan's history, or, when Etherscan cannot serve this network at all (no key, the local chain, a chain
   * the key does not cover), the wallet's own node (#280). A passing Etherscan failure (rate limit, Tor down) is
   * told as it is, not hidden behind a shorter node read.
   */
  async #history(query: HistoryQuery): Promise<Record<string, unknown>> {
    const node = this.#port.getNodeHistory?.bind(this.#port);
    let why: string;
    try {
      return await this.#explorerSource().history(query);
    } catch (err) {
      const noExplorer = err instanceof AccessLayerError && err.code === "EXPLORER_UNAVAILABLE" && (!this.#explorer || err.details.some((c) => NO_EXPLORER_CODES.has(c)));
      if (!node || !noExplorer) throw err;
      why = err.details.includes("LOCAL_NETWORK") ? "No block explorer indexes the local test network." : err.details.includes("CHAIN_NOT_COVERED") ? "Etherscan's plan for this API key does not cover this network." : "Etherscan is not set up (no ETHERSCAN_API_KEY in .env).";
    }
    // includeUntrusted is not read there: the node reads listed tokens only.
    return { explorer: `${why} So this was read from the wallet's own node instead.`, ...(await node(query)) };
  }

  #explorerSource(): ExplorerSource {
    if (!this.#explorer) throw new AccessLayerError("EXPLORER_UNAVAILABLE", EXPLORER_NOT_SET_UP);
    return this.#explorer;
  }

  /**
   * An address for an Etherscan lookup: a 0x address, a contact's address or an ENS name's, or the connected
   * account when `value` is absent. Lower-case, as the chat server takes it.
   */
  async #lookupAddress(value: string | undefined, field: string): Promise<string> {
    if (value === undefined) {
      const info = await this.#port.getWalletInfo();
      if (!info.address) throw new AccessLayerError("WALLET_NOT_CONNECTED", "No account is connected, so there is no history to read. Connect the wallet, or give an address.");
      return info.address.toLowerCase();
    }
    // Haiku quoted a contact name inside the argument ("\"Arjun\"", live run): the quotes are not part of it.
    const name = value.trim().replace(/^["'`]+|["'`]+$/g, "");
    const r = this.#addressBook.resolve(name);
    if (r.status === "resolved") return r.address.toLowerCase();
    if (r.status === "unknown_name" && looksLikeEnsName(name)) return (await this.#port.resolveEnsName(name)).address.toLowerCase();
    // error-message-ok: model-facing tool argument error
    if (r.status === "invalid_address") throw new AccessLayerError("INVALID_ARGUMENTS", `${field} is not a valid 0x address.`);
    // error-message-ok: model-facing tool argument error
    throw new AccessLayerError("INVALID_ARGUMENTS", `${field} is not a contact in the address book (or is several). Ask the user for the address or the exact contact name.`);
  }

  /** The result with `contact` (the saved name) next to every counterparty, creator or address that is a contact. */
  #withContacts(result: Record<string, unknown>): Record<string, unknown> {
    const names = new Map(this.#addressBook.entries().map((e) => [e.address.toLowerCase(), e.name]));
    const mark = (value: unknown, depth: number): unknown => {
      if (depth > 6 || value === null || typeof value !== "object") return value;
      if (Array.isArray(value)) return value.map((v) => mark(v, depth + 1));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = mark(v, depth + 1);
        const name = (k === "counterparty" || k === "creator" || k === "address") && typeof v === "string" ? names.get(v.toLowerCase()) : undefined;
        if (name !== undefined) out[k === "counterparty" ? "contact" : `${k}Contact`] = name;
      }
      return out;
    };
    return mark(result, 0) as Record<string, unknown>;
  }

  /**
   * MetaMask automation tools. The two no-argument reads and the status read are parsed here; the
   * propose_* arguments go to the port as they are, whose strict schemas own their validation.
   */
  async #runAutomation(name: AutomationToolName, args: unknown): Promise<unknown> {
    if (name === "get_wallet_request_status") {
      const a = parse(walletRequestStatusArgs, args);
      if (!WALLET_REQUEST_ID.test(a.requestId.trim())) return NOT_A_REQUEST_ID;
    }
    const port = this.#automations;
    if (!port) throw new AccessLayerError("WALLET_NOT_CONNECTED", AUTOMATIONS_UNAVAILABLE_MESSAGE);
    switch (name) {
      case "get_smart_account_status":
        parse(emptyArgs, args);
        return port.getSmartAccountStatus();
      case "list_permissions":
        parse(emptyArgs, args);
        return port.listPermissions();
      case "get_wallet_request_status":
        return port.getWalletRequestStatus(parse(walletRequestStatusArgs, args));
      default: {
        const method = AUTOMATION_TOOL_METHODS[name];
        return port[method](args);
      }
    }
  }

  /**
   * Deterministic gate: while any read document is ambiguous, a transfer that uses one of its
   * candidates (address or amount) needs the user's own message to name that candidate.
   * Arguments are read leniently here; the port validates them fully.
   */
  #requireUserChoice(args: unknown): void {
    if (!this.#documents || this.#candidates.size === 0) return;
    const entries = [...this.#candidates.values()];
    const userText = this.#documents.currentUserRequest();
    const refuse = () => new AccessLayerError("INVALID_ARGUMENTS", ASK_USER_TO_CHOOSE);

    // An ambiguous document with no listable candidate: the user must name some address or amount.
    if (entries.some((e) => e.unlisted) && !ADDRESS_TOKEN.test(userText) && namedAmountsWei(userText).size === 0) {
      throw refuse();
    }

    const a = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
    if (typeof a.recipient === "string") {
      // Resolve as the port would, so a contact whose address is a candidate is gated too.
      const raw = a.recipient.trim();
      const r = this.#addressBook.resolve(raw);
      const address = (r.status === "resolved" ? r.address : raw).toLowerCase();
      if (entries.some((e) => e.addresses.has(address))) {
        const named = occursAsToken(address, userText) || (r.status === "resolved" && r.source === "address_book" && occursAsWord(raw, userText));
        if (!named) throw refuse();
      }
    }

    // Amounts are compared as values: "1250", "1,250.00" and "1250.0" are the same candidate.
    let wei: bigint | undefined;
    if (typeof a.amountEth === "string") wei = toWei(a.amountEth);
    else if (typeof a.amountWei === "string" && WEI_DIGITS.test(a.amountWei)) wei = BigInt(a.amountWei);
    if (wei !== undefined && entries.some((e) => e.amountsWei.has(wei)) && !namedAmountsWei(userText).has(wei)) {
      throw refuse();
    }
  }
}

function withoutNextStep(value: object): object {
  const rest: Record<string, unknown> = { ...value };
  delete rest.nextStep;
  return rest;
}

/** The one payee address and the one amount code found in a document (`fields`). */
function hasPayment(facts: unknown): boolean {
  const fields = (facts as { fields?: unknown }).fields;
  const names = new Set((Array.isArray(fields) ? fields : []).map((f) => (f as { name?: unknown } | null)?.name));
  return names.has("payee_address") && names.has("amount");
}

/** Payment values that require the user to choose before proposing. */
function rememberCandidates(facts: unknown): RememberedCandidates | undefined {
  const f = facts as { needsUserChoice?: unknown; candidates?: unknown; fields?: unknown };
  if (f.needsUserChoice !== true) return undefined;
  const addresses = new Set<string>();
  const amountsWei = new Set<bigint>();
  const entries = [f.candidates, f.fields].flatMap((list) => Array.isArray(list) ? list : []);
  for (const c of entries as Array<{ name?: unknown; value?: unknown }>) {
    if (typeof c !== "object" || c === null || typeof c.value !== "string") continue;
    if (c.name === "payee_address") addresses.add(c.value.trim().toLowerCase());
    else if (c.name === "amount") {
      const wei = toWei(c.value);
      if (wei !== undefined) amountsWei.add(wei);
    }
  }
  return { addresses, amountsWei, unlisted: addresses.size === 0 && amountsWei.size === 0 };
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, args: unknown): T {
  const r = schema.safeParse(args);
  if (!r.success) {
    // An unknown argument name also gets the names the tool takes, so a small model ("tokens" for
    // "token") can correct its call in one try instead of guessing again.
    const allowed = acceptedKeys(schema);
    const takes = allowed.length ? `; this tool takes only: ${allowed.join(", ")}` : "; this tool takes no arguments";
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      // error-message-ok: model-facing tool argument error
      "Tool arguments do not match the schema.",
      r.error.issues.map((i) => argumentIssue(i, 300) + (i.code === "unrecognized_keys" && i.path.length === 0 ? takes : "")),
    );
  }
  return r.data;
}

/** The argument names an object schema accepts, through refinements. */
function acceptedKeys(schema: z.ZodTypeAny): string[] {
  if (schema instanceof z.ZodObject) return Object.keys(schema.shape as Record<string, unknown>);
  if (schema instanceof z.ZodEffects) return acceptedKeys(schema.innerType());
  return [];
}
