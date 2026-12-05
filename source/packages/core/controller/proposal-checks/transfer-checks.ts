import { formatEther, ZeroAddress } from "ethers";
import type { KnownAddresses } from "../known-addresses.js";
import type { Address, TransactionWallet, UnsignedTransaction } from "../../wallet/types.js";
import type { NetworkConfig } from "../../../shared/config/networks.js";
import { AccessLayerError, INTERNAL_MESSAGE, toErrorInfo } from "../../../shared/errors/errors.js";
import { formatRate, formatUsdCents, parseUsdCents, usdCentsToWei, type EthUsdQuote } from "../../pricing/eth-usd.js";
import { normalizeEnsName, type EnsResolution } from "../../ens/ens.js";
import { sameAddress } from "../../wallet/address.js";
import { DIRECT_FORM_VERSION, groundUserForm, type UserTransferForm } from "../../intent/form.js";
import { amountsInDigits } from "../../intent/number-words.js";
import { readNumber } from "../../intent/layer/reader.js";
import { clarifiedAmount } from "../../intent/layer/match.js";
import type {
  FieldProvenance,
  GroundContext,
  GroundOutcome,
  IntentLayer,
  JudgeRequest,
} from "../../intent/layer.js";
import type { AddressBook } from "../../permissions/address-book.js";
import type { SpendingPolicy } from "../../permissions/policy.js";
import { TokenRegistry } from "../../permissions/token-registry.js";
import { AccountReader, type TokenInfo } from "../../reads/account-reader.js";
import { sanitizeUntrustedText } from "../../tokens/erc20.js";
import { buildTransfer } from "../../transaction/transaction.js";
import {
  c,
  runOfflineChecks,
  runOnlineChecks,
  type CheckId,
  type CheckResult,
  type TokenPolicyContext,
} from "../../validation/checks.js";
import type {
  ProposalConversion,
  ProposalEns,
  ProposalRecord,
  ProposalTokenSnapshot,
} from "../proposal-store.js";
import type { Evaluation, EvaluateResult } from "../types.js";
import { TOKEN_UNREADABLE } from "../messages.js";
import { COMPUTE_AMOUNT_TOOL, evaluateAmountExpression } from "../../tools/amount-expression.js";
import { ChainReads } from "./chain-reads.js";
import { mapLimit } from "./map-limit.js";
import { PrimedJudges, type JudgeManyPort, type JudgePort } from "./primed-judges.js";

/** Words written like ENS names (`label.eth`); never part of a longer name. */
const ENS_IN_TEXT = /(?<![\p{L}\p{N}_.-])[^\s.,;:!?"'()<>[\]{}]+(?:\.[^\s.,;:!?"'()<>[\]{}]+)*\.eth(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/giu;

export type { JudgeManyPort, JudgePort } from "./primed-judges.js";

export interface TransferChecksOptions {
  /** The address-poisoning check's reference: contacts, own account, past payees (known-addresses.ts). */
  readonly known: KnownAddresses;
  readonly addressBook: AddressBook;
  readonly chainReads: ChainReads;
  readonly currentUserRequest: (() => string) | undefined;
  readonly intent: IntentLayer;
  /**
   * intent-v13: asks the judge whether the user asked for a payment (a separate model call through the chat server).
   * Absent, or failing, the layer is told the judge is unavailable and asks the user.
   */
  readonly judge?: JudgePort | undefined;
  /** Several payments of one step in one judge call (primeJudges). Absent: each payment asks on its own. */
  readonly judgeMany?: JudgeManyPort | undefined;
  readonly network: NetworkConfig;
  readonly policy: () => SpendingPolicy;
  readonly reader: AccountReader;
  readonly tokens: TokenRegistry;
  readonly wallet: TransactionWallet;
  /** Whether a whole-balance payment was already made from this user message (GroundContext.wholeBalanceUsed). */
  readonly wholeBalanceUsed?: ((turnId: string) => boolean) | undefined;
  /** The turn of this chat's newest identical payment that may have paid (GroundContext.paidIn, #493). */
  readonly paidIn?: ((key: string) => string | undefined) | undefined;
}

/**
 * Checks a proposed ETH or ERC-20 transfer before it becomes a proposal (#102): grounds it in what
 * the user asked (intent layer), resolves the token, and runs the policy checks against fresh chain
 * state. Also builds the token policy and trust context the final checks reuse. Never writes a proposal.
 */
/** How many payments of a batch primeJudges works out at once. */
const PREPARE_AT_ONCE = 8;

export class TransferChecks {
  readonly #addressBook: AddressBook;
  readonly #known: KnownAddresses;
  readonly #chainReads: ChainReads;
  readonly #currentUserRequest: (() => string) | undefined;
  readonly #intent: IntentLayer;
  readonly #judges: PrimedJudges;
  readonly #network: NetworkConfig;
  readonly #policy: () => SpendingPolicy;
  readonly #reader: AccountReader;
  readonly #tokens: TokenRegistry;
  readonly #wallet: TransactionWallet;
  readonly #wholeBalanceUsed: ((turnId: string) => boolean) | undefined;
  readonly #paidIn: ((key: string) => string | undefined) | undefined;

  constructor(options: TransferChecksOptions) {
    this.#wholeBalanceUsed = options.wholeBalanceUsed;
    this.#paidIn = options.paidIn;
    this.#addressBook = options.addressBook;
    this.#known = options.known;
    this.#judges = new PrimedJudges(options.judge, options.judgeMany);
    this.#chainReads = options.chainReads;
    this.#currentUserRequest = options.currentUserRequest;
    this.#intent = options.intent;
    this.#network = options.network;
    this.#policy = options.policy;
    this.#reader = options.reader;
    this.#tokens = options.tokens;
    this.#wallet = options.wallet;
  }

  /**
   * Asks the judge about several payments in one call before they are proposed one by one: each payment's request is
   * worked out as proposing it would (nothing counted or created), the ones that read the same messages go together,
   * and each answer is kept for its request. Proposing then uses the kept answer when its request is the same; any
   * other request (or a failed call) asks the judge on its own, as before. Returns a function that drops what was
   * not used.
   */
  async primeJudges(argsList: readonly unknown[]): Promise<() => void> {
    if (argsList.length < 2) return () => {};
    // Runs even when the judge cannot be asked about several at once: inside `shared` (proposeBatchPayment), this
    // pass reads every payment's chain state, PREPARE_AT_ONCE at a time, and proposing them one by one then reuses it
    // instead of reading again, one payment after another.
    const outs = await mapLimit(argsList, PREPARE_AT_ONCE, (args) => this.#evaluate(args, "prepare").catch(() => null));
    if (!this.#judges.batches) return () => {};
    const requests = outs.flatMap((out) => (out?.kind === "needs_judge" ? [out.request] : []));
    return this.#judges.prime(requests);
  }

  /** Runs `work` with the chain reads shared by every payment in it (ChainReads.shared). */
  shared<T>(work: () => Promise<T>): Promise<T> {
    return this.#chainReads.shared(work);
  }

  /** `when`: how and when an automation pays (automations/service.ts), for the judge. Absent: one payment now. */
  async evaluate(rawArgs: unknown, purpose: "check" | "propose", form?: UserTransferForm, when?: string, timing?: "later" | "repeat"): Promise<EvaluateResult> {
    const out = await this.#evaluate(rawArgs, purpose, form, when, timing);
    // "propose" asks the judge itself: a request comes back only with "prepare".
    return out.kind === "needs_judge" ? { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } } : out;
  }

  async #evaluate(
    rawArgs: unknown,
    purpose: "check" | "propose" | "prepare",
    form?: UserTransferForm,
    when?: string,
    timing?: "later" | "repeat",
  ): Promise<EvaluateResult | { kind: "needs_judge"; request: JudgeRequest }> {
    // An amount written in words ("twenty", as the chat server puts the user's own words back) in digits.
    const digits = amountsInDigits(rawArgs);
    if (!digits.ok) return { kind: "invalid", error: { code: "INVALID_ARGUMENTS", message: digits.message } };
    // An amount with a comma, as the chat server puts it back exactly as the user wrote it ("0,5", "0,055"): read
    // like the user's own words, so one reading is used and several are asked about with buttons, never refused.
    const commas = amountsWithCommas(digits.args);
    if (commas.kind === "unclear") return commas.outcome;
    // A fraction ("1/1000"): worked out exactly, as compute_amount would; one that is not exact is asked about.
    // A formula of the user's numbers ("0.02 / 2"), #554: recorded as compute_amount's would be, so the card shows it.
    const fractions = amountsAsFractions(commas.args, COMMA_AMOUNTS, (expression) => {
      const turn = this.#intent.latestUserTurn?.();
      if (turn !== undefined) this.#intent.observeToolResult(turn, COMPUTE_AMOUNT_TOOL, { ok: true, result: {} }, JSON.stringify({ expression }));
    });
    if (fractions.kind === "unclear") return fractions.outcome;
    const args = fractions.args;
    // A model's arguments are grounded by the intent layer; the user's own form values by the form step.
    const ground = (ctx: GroundContext): GroundOutcome =>
      form !== undefined ? groundUserForm(form, ctx) : this.#intent.groundTransfer(args, ctx);
    let ctx: GroundContext = {
      addressBook: this.#addressBook,
      configuredChainId: this.#network.chainId,
      nativeSymbol: this.#network.currencySymbol,
      assetLabels: this.#tokens.list().map((t) => t.symbol),
      purpose,
      ...(this.#wholeBalanceUsed ? { wholeBalanceUsed: this.#wholeBalanceUsed } : {}),
      ...(this.#paidIn ? { paidIn: this.#paidIn } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(timing !== undefined ? { timing } : {}),
    };
    let normalized = ground(ctx);
    let ens: EnsResolution | undefined;
    if (normalized.kind === "needs_ens") {
      // The recipient is an ENS name. Look it up in the app's own registry (never ask the model), then
      // ground again with its address; every later call keeps it.
      const read = await this.#chainReads.resolveEns(normalized.name);
      if ("error" in read) return { kind: "invalid", error: read.error };
      ens = read.resolution;
      ctx = { ...ctx, ens: { name: ens.name, address: ens.address, network: this.#network.name } };
      normalized = ground(ctx);
      if (normalized.kind === "needs_ens") return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
    }
    let tokenInfo: TokenInfo | undefined;
    if (normalized.kind === "needs_token") {
      // The arguments are well formed and name a token. Resolve it against the trusted list and
      // the chain, then ground again so the amount is converted with the right decimals.
      const resolved = await this.resolveTransferToken(normalized.token);
      if (resolved.kind !== "token") return resolved;
      tokenInfo = resolved.info;
      ctx = {
        ...ctx,
        token: {
          address: tokenInfo.address,
          listed: tokenInfo.listed,
          decimals: tokenInfo.decimals,
          // Only the trusted list's label: an unlisted token's own symbol may imitate another token.
          ...(tokenInfo.listed && tokenInfo.symbol !== null ? { label: tokenInfo.symbol } : {}),
        },
      };
      normalized = ground(ctx);
      if (normalized.kind === "needs_token" || normalized.kind === "needs_ens") return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
    }
    let quote: EthUsdQuote | undefined;
    if (normalized.kind === "needs_price") {
      // A dollar amount: read the ETH/USD price from the app's own feed (never the model's), then
      // ground again so the layer converts it and checks the dollars against the user's words.
      const read = await this.#chainReads.readPrice();
      if ("error" in read) return { kind: "invalid", error: read.error };
      quote = read.quote;
      ctx = { ...ctx, ethUsd: { answer: quote.answer, decimals: quote.decimals } };
      normalized = ground(ctx);
      if (normalized.kind === "needs_price" || normalized.kind === "needs_token" || normalized.kind === "needs_ens") return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
    }
    // The account whose whole balance was read: the payment must be built for exactly that one.
    let balanceAccount: Address | undefined;
    if (normalized.kind === "needs_balance") {
      // The user's typed words asked for their whole balance (#299). Read it with the checked reads (never the model's
      // number or a tool result), then ground again so the layer works out the amount from it.
      balanceAccount = (await this.#wallet.getAccount().catch(() => null)) ?? undefined;
      const read = await this.#chainReads.wholeBalance(normalized.asset, normalized.recipient, balanceAccount ?? null);
      if ("error" in read) return { kind: "invalid", error: read.error };
      ctx = { ...ctx, balance: read.balance };
      normalized = ground(ctx);
      if (normalized.kind === "needs_balance" || normalized.kind === "needs_price" || normalized.kind === "needs_token" || normalized.kind === "needs_ens") {
        return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
      }
    }
    if (normalized.kind === "needs_judge") {
      if (purpose === "prepare") return { kind: "needs_judge", request: normalized.request };
      // intent-v13: whether the user asked for this payment, from the judge (or its answer primeJudges kept for this
      // exact request); the layer decides from its answer.
      normalized = ground({ ...ctx, judge: await this.#judges.ask(normalized.request) });
      if (normalized.kind === "needs_judge" || normalized.kind === "needs_balance" || normalized.kind === "needs_price" || normalized.kind === "needs_token" || normalized.kind === "needs_ens") {
        return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
      }
    }
    if (normalized.kind === "invalid") {
      return {
        kind: "invalid",
        error: normalized.details.length
          ? { code: normalized.code, message: normalized.message, details: normalized.details }
          : { code: normalized.code, message: normalized.message },
      };
    }
    if (normalized.kind === "clarification") {
      return { kind: "clarification", missing: normalized.missing, questions: normalized.questions, reasons: normalized.reasons };
    }

    const account = await this.#wallet.getAccount().catch(() => null);
    // A whole balance read for one account is never paid from another (the user switched accounts in between).
    if (balanceAccount !== undefined && (account === null || !sameAddress(account, balanceAccount))) {
      return { kind: "invalid", error: { code: "WALLET_NOT_CONNECTED", message: "The wallet account changed while your balance was being read, so nothing was proposed. Ask again." } };
    }
    const sender = account ?? (ZeroAddress as Address);
    const intent = normalized.intent;
    const conversion = quote && normalized.usdCents !== undefined ? toConversion(normalized.usdCents, quote) : undefined;
    // The layer converts only on the second call, with the price above; anything else is a bug.
    if ((conversion !== undefined) !== (normalized.usdCents !== undefined) || (conversion && intent.kind !== "native_transfer")) {
      return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
    }
    // An ENS recipient is exactly the address read for the name; anything else is a bug.
    if ((ens !== undefined) !== (normalized.recipientSource === "ens") || (ens && !sameAddress(ens.address, intent.recipient))) {
      return { kind: "invalid", error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
    }
    const ensRecord: ProposalEns | undefined = ens ? { ...ens, network: this.#network.name } : undefined;
    const base = buildTransfer(intent, sender);
    const offline = runOfflineChecks(intent, this.#policy(), {
      configuredChainId: this.#network.chainId,
      recipientSource: normalized.recipientSource,
      recipientInAddressBook: this.#addressBook.contains(intent.recipient),
      ...this.#known.lookalikeContext(intent.recipient, account),
      ...this.tokenPolicyContext(intent),
      // For the form, the user's own words are the recipient field they filled in.
      ...this.#namedContactContext(intent.recipient, normalized.provenance, form?.recipient, ens?.name),
    });
    const state = await this.#chainReads.onlineState(base, account);
    // The token contract was read a moment ago in `#resolveTransferToken`; only the balance is new here.
    const tokenState = intent.kind === "erc20_transfer" ? await this.#chainReads.tokenOnlineState(intent, account, { verifyContract: false, inFlight: state.inFlight }) : undefined;
    const online = runOnlineChecks(base, state, tokenState);
    const transaction: UnsignedTransaction = state.gasEstimate !== null ? { ...base, gasLimit: state.gasEstimate } : base;
    return {
      kind: "evaluated",
      intent,
      recipientSource: normalized.recipientSource,
      ...(normalized.recipientName !== undefined ? { recipientName: normalized.recipientName } : {}),
      provenance: normalized.provenance,
      ...(normalized.asked !== undefined ? { asked: normalized.asked } : {}),
      ...(normalized.pastedRequest !== undefined ? { pastedRequest: normalized.pastedRequest } : {}),
      ...(normalized.timingTick !== undefined ? { timingTick: normalized.timingTick } : {}),
      confirmations: normalized.confirmations,
      ...(normalized.claim !== undefined ? { claim: normalized.claim } : {}),
      ...(form !== undefined ? { origin: DIRECT_FORM_VERSION } : {}),
      transaction,
      ...(tokenInfo ? { token: toSnapshot(tokenInfo) } : {}),
      ...(conversion ? { conversion } : {}),
      ...(ensRecord ? { ens: ensRecord } : {}),
      checks: [
        ...provenanceChecks(normalized.provenance),
        ...(ensRecord ? [ensCheck(ensRecord)] : []),
        ...(conversion ? [conversionCheck(conversion)] : []),
        ...offline,
        ...online,
      ],
      estimatedFeeWei: state.gasEstimate !== null && state.gasPriceWei !== null ? state.gasEstimate * state.gasPriceWei : null,
      account,
      walletChainId: state.walletChainId,
    };
  }

  /**
   * compute_usd_to_eth: a dollar amount in ETH at the price the app reads from its own feed, rounded up to the next wei,
   * as propose_transfer's amountUsd is converted. Throws when the amount cannot be read or there is no usable price.
   */
  async convertUsdToEth(args: Record<string, unknown>): Promise<UsdInEth> {
    const read = readDollars(args);
    if ("error" in read) {
      const e = read.error;
      throw new AccessLayerError("INVALID_ARGUMENTS", e.kind === "invalid" ? e.error.message : e.kind === "clarification" ? e.questions.join(" ") : INTERNAL_MESSAGE);
    }
    const price = await this.#chainReads.readPrice();
    if ("error" in price) throw new AccessLayerError(price.error.code, price.error.message);
    return {
      amountUsd: formatUsdCents(read.cents),
      amountEth: formatEther(usdCentsToWei(read.cents, price.quote)),
      rate: formatRate(price.quote),
      priceFeed: price.quote.label,
    };
  }

  /** The address an ENS name points to on the app's network, for `resolve_recipient`. Throws when it has none. */
  async resolveEnsName(name: string): Promise<{ readonly name: string; readonly address: Address; readonly network: string }> {
    const read = await this.#chainReads.resolveEns(name);
    if ("error" in read) throw new AccessLayerError(read.error.code, read.error.message);
    return { name: read.resolution.name, address: read.resolution.address, network: this.#network.name };
  }

  /** Finds the token a proposal names. Unknown labels are a question for the user, never a guess. */
  async resolveTransferToken(
    reference: string,
  ): Promise<{ readonly kind: "token"; readonly info: TokenInfo } | Exclude<EvaluateResult, Evaluation>> {
    const resolved = this.#tokens.resolve(reference);
    if (resolved.status === "invalid_address") {
      return {
        kind: "invalid",
        error: { code: "INVALID_ARGUMENTS", message: "The token is not a valid Ethereum address (wrong length, characters or checksum). Check the token address for typos." },
      };
    }
    if (resolved.status === "unknown_symbol") {
      const listed = this.#tokens.list().map((t) => t.symbol).join(", ") || "(none)";
      return {
        kind: "clarification",
        missing: ["token"],
        reasons: [],
        questions: [
          `"${sanitizeUntrustedText(resolved.value)}" is not on the app's trusted token list (listed: ${listed}). Ask the user for the token's contract address; never guess one.`,
        ],
      };
    }
    // Token contracts are read through the wallet's connection, so it must be on the app's network.
    const wrongNetwork = await this.#chainReads.wrongNetwork("the token cannot be read from another network");
    if (wrongNetwork) return { kind: "invalid", error: wrongNetwork };
    try {
      const info = await this.#reader.tokenInfo(resolved.status === "listed" ? { listed: resolved.token } : { unlisted: resolved.address });
      return { kind: "token", info };
    } catch (err) {
      const info = toErrorInfo(err);
      return {
        kind: "invalid",
        error:
          info.code === "TOKEN_CONTRACT_INVALID"
            ? info
            : { code: "TOKEN_CONTRACT_INVALID", message: TOKEN_UNREADABLE },
      };
    }
  }

  /**
   * Named-contact context from the user's own message; empty (check skipped) without one. An ENS name in
   * the message names no contact ("alice.eth" is not the contact Alice); the name typed counts as the
   * recipient typed. Whether the user typed the address in that message comes from where the intent layer recorded it
   * came from, never from finding it somewhere in the message: a pasted "Rahul's new address is 0x…" holds the address
   * too, and is someone else's words (AU-004). The form's recipient field is the user's own typing.
   */
  #namedContactContext(
    recipient: string,
    provenance: readonly FieldProvenance[],
    formRecipient?: string,
    ensName?: string,
  ): { namedContacts?: readonly { name: string; address: string }[]; recipientTypedByUser?: boolean } {
    if (formRecipient === undefined && !this.#currentUserRequest) return {};
    let request = "";
    try {
      request = formRecipient !== undefined ? String(formRecipient) : String(this.#currentUserRequest?.() ?? "");
    } catch {
      request = "";
    }
    if (formRecipient !== undefined) {
      const typedName = ensName !== undefined && [...request.matchAll(ENS_IN_TEXT)].some((m) => normalizeEnsName(m[0]) === ensName);
      return { namedContacts: this.#addressBook.mentionedIn(request.replace(ENS_IN_TEXT, " ")), recipientTypedByUser: typedName || request.toLowerCase().includes(recipient.toLowerCase()) };
    }
    // A chat request reads the latest message and every message the recipient came from (AU-004): "Hi, it's Rahul. My
    // new address is <pasted>", then "yes, I've confirmed it" still names Rahul. Each source message that names a
    // contact counts as one where the user may have typed the address with the name.
    const latest = this.#intent.latestUserTurn?.();
    const naming: { turn: string | undefined; text: string }[] = [{ turn: latest, text: request }];
    for (const turn of sourceTurns(provenance)) {
      if (turn === latest) continue;
      const text = this.#intent.userMessageText?.(turn);
      if (text && this.#addressBook.mentionedIn(text.replace(ENS_IN_TEXT, " ")).length) naming.push({ turn, text });
    }
    const texts = naming.map((m) => m.text).join("\n");
    const typedName = ensName !== undefined && [...texts.matchAll(ENS_IN_TEXT)].some((m) => normalizeEnsName(m[0]) === ensName);
    return {
      namedContacts: this.#addressBook.mentionedIn(texts.replace(ENS_IN_TEXT, " ")),
      recipientTypedByUser: typedName || typedIn(provenance, naming.map((m) => m.turn)),
    };
  }

  /** What the trusted list says about an ERC-20 transfer's token and recipient. Empty for ETH. */
  tokenPolicyContext(intent: ProposalRecord["intent"]): { token?: TokenPolicyContext; recipientIsTokenContract?: boolean } {
    if (intent.kind !== "erc20_transfer") return {};
    const listed = this.#tokens.resolve(intent.token);
    return {
      token: listed.status === "listed"
        ? { listed: true, maxTransferRaw: listed.token.maxTransferRaw, symbol: listed.token.symbol, decimals: listed.token.decimals }
        : { listed: false },
      recipientIsTokenContract: this.#tokens.resolve(intent.recipient).status === "listed",
    };
  }

  /** What the trusted list says about a token, read from the registry every time. */
  tokenTrustContext(token: string): TokenPolicyContext {
    const listed = this.#tokens.resolve(token);
    return listed.status === "listed" ? { listed: true, maxTransferRaw: listed.token.maxTransferRaw } : { listed: false };
  }
}

export function toSnapshot(info: TokenInfo): ProposalTokenSnapshot {
  return {
    address: info.address,
    listed: info.listed,
    symbol: info.symbol,
    name: info.name,
    decimals: info.decimals,
    ...(info.untrustedSymbol !== undefined ? { untrustedSymbol: info.untrustedSymbol } : {}),
    ...(info.untrustedName !== undefined ? { untrustedName: info.untrustedName } : {}),
  };
}

/** A tracked field's card line: its check id and the word it starts with. A swap's two assets share one id. */
const SOURCE_LINES: Readonly<Record<FieldProvenance["field"], readonly [CheckId, string]>> = {
  recipient: ["recipient_source", "Recipient"],
  amount: ["amount_source", "Amount"],
  pay: ["asset_source", "Token paid"],
  receive: ["asset_source", "Token bought"],
};

/**
 * The user typed the recipient in a message that names the contact, or in their latest (`turns`): a `user` source
 * there. Typed in an earlier question ("is 0x… legit?"), or only pasted, from a document or a tool, it was not.
 */
function typedIn(provenance: readonly FieldProvenance[], turns: readonly (string | undefined)[]): boolean {
  return provenance.find((f) => f.field === "recipient")?.sources.some((s) => s.kind === "user" && turns.includes(s.turnId)) ?? false;
}

/** The turns of the user's messages the recipient came from: typed, pasted, a named contact, an ENS name or a tool result. */
function sourceTurns(provenance: readonly FieldProvenance[]): string[] {
  const sources = provenance.find((f) => f.field === "recipient")?.sources ?? [];
  return [...new Set(sources.flatMap((s) => ("turnId" in s && typeof s.turnId === "string" ? [s.turnId] : [])))];
}

/** One card line per tracked field: pass when the user chose the value, warn when it needs a tick. */
export function provenanceChecks(provenance: readonly FieldProvenance[]): CheckResult[] {
  return provenance.map((p) => {
    const [id, word] = SOURCE_LINES[p.field];
    return { id, status: p.decision === "ok" ? "pass" : "warn", message: `${word}: ${p.label}` };
  });
}

/** The conversion record a proposal keeps: the dollars and exactly the price read from the feed. */
export function toConversion(usdCents: string, quote: EthUsdQuote): ProposalConversion {
  return {
    usdCents,
    answer: quote.answer.toString(),
    decimals: quote.decimals,
    roundId: quote.roundId.toString(),
    updatedAt: quote.updatedAt,
    feed: quote.feed,
    label: quote.label,
  };
}

/** Says on the card which ENS name the recipient came from, and on which network it was read. */
function ensCheck(ens: ProposalEns): CheckResult {
  return c("recipient_ens", "pass", `The ENS name ${ens.name} points to ${ens.address} on ${ens.network} (read from its ENS registry just now).`);
}

/** Says on the card how the ETH amount was worked out, so a failed limit or balance check reads in both. */
export function conversionCheck(conv: ProposalConversion): CheckResult {
  const rate = formatRate({ answer: BigInt(conv.answer), decimals: conv.decimals });
  return c("usd_rate_current", "pass", `$${formatUsdCents(BigInt(conv.usdCents))} converted to ETH at 1 ETH = $${rate} (${conv.label}), rounded up to the next wei.`);
}

/** A transfer's amount arguments that may carry the user's own comma ("0,055"). */
const COMMA_AMOUNTS = ["amountEth", "amount", "amountUsd"] as const;

/** The unit a transfer amount argument's buttons show: ETH, USD, or the token the arguments name. */
const transferUnit = (key: string, a: Record<string, unknown>): string | null =>
  key === "amountEth" ? "ETH" : key === "amountUsd" ? "USD" : tokenUnit(a.token);

/** A token symbol the model passed, as a button's unit; null for an address or anything else. */
export const tokenUnit = (token: unknown): string | null => (typeof token === "string" && /^[A-Za-z][A-Za-z0-9.]{0,11}$/.test(token) ? token.toUpperCase() : null);

/** A plain fraction, as the chat server's guard lets it through (tool_calls.py _FRACTION_FORM). */
const FRACTION_FORM = /^\s*\d{1,30}(?:\.\d{1,18})?\s?\/\s?\d{1,30}(?:\.\d{1,18})?\s*$/;
/**
 * A formula of numbers ("0.02 / 2", "0.0003 * 10", "(0.05 - 0.01) / 2"), #554: the model writes the user's numbers in
 * the amount itself instead of a compute_amount call first, which small models made and then stopped at. At least one
 * operator between two numbers: "10%" alone is a share of something not named, never 0.1 of the asset.
 */
const FORMULA_FORM = /^\s*\(?\s*\d[\d.\s()%]*(?:[-+*/]\s*\(?\s*\d[\d.\s()%]*\)?\s*)+$/;

/**
 * An amount argument written as a plain fraction ("1/1000"), worked out exactly with compute_amount's own evaluator
 * (tools/amount-expression.ts). One that does not come out exact ("1/3") is asked about, never rounded. The intent
 * layer then reads the result as any amount the user did not write as a number (the assistant's reading, with a tick).
 * `keys`: the amount arguments (a transfer's by default; a swap passes its own).
 */
/** A dollar amount converted to ETH (compute_usd_to_eth's result): what the model reads, and the intent layer records. */
export interface UsdInEth {
  /** "50.00" */
  readonly amountUsd: string;
  /** The ETH, exact to the wei, e.g. "0.016666666666666667". */
  readonly amountEth: string;
  /** Dollars per ETH, e.g. "3,000.00". */
  readonly rate: string;
  readonly priceFeed: string;
}

const USD_AMOUNT = ["amountUsd"] as const;

/**
 * `amountUsd` read as propose_transfer's is: words in digits, the user's comma with the reader's rules (several readings
 * are asked about), a plain fraction worked out; then its whole cents. `rest`: the other arguments.
 */
export function readDollars(args: Record<string, unknown>): { readonly cents: bigint; readonly rest: Record<string, unknown> } | { readonly error: Exclude<EvaluateResult, Evaluation> } {
  const invalid = (message: string) => ({ error: { kind: "invalid" as const, error: { code: "INVALID_ARGUMENTS" as const, message } } });
  const digits = amountsInDigits(args, USD_AMOUNT);
  if (!digits.ok) return invalid(digits.message);
  const commas = amountsWithCommas(digits.args, USD_AMOUNT, () => "USD");
  if (commas.kind === "unclear") return { error: commas.outcome };
  const fractions = amountsAsFractions(commas.args, USD_AMOUNT);
  if (fractions.kind === "unclear") return { error: fractions.outcome };
  const { amountUsd, ...rest } = fractions.args as Record<string, unknown>;
  const cents = typeof amountUsd === "string" ? parseUsdCents(amountUsd) : null;
  if (cents === null) {
    return invalid('amountUsd must be a plain positive dollar amount with at most two decimals, such as "50" or "12.50" (no sign, spaces, commas, $ or exponent). To pay a worked-out dollar amount, get it from compute_amount with for: "amountUsd", which gives whole cents.');
  }
  return { cents, rest };
}

export function amountsAsFractions(
  args: unknown,
  keys: readonly string[] = COMMA_AMOUNTS,
  onFormula?: (expression: string) => void,
): { kind: "ok"; args: unknown } | { kind: "unclear"; outcome: Exclude<EvaluateResult, Evaluation> } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { kind: "ok", args };
  const a = args as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const key of keys) {
    const v = a[key];
    if (typeof v !== "string") continue;
    // A formula only where it is recorded for the card (a transfer's, `onFormula`); elsewhere a plain fraction.
    if (!FRACTION_FORM.test(v) && !(onFormula && FORMULA_FORM.test(v))) continue;
    const raw = v.trim();
    const r = evaluateAmountExpression(raw);
    if (r.ok && r.exact) {
      out ??= { ...a };
      out[key] = r.value;
      // Recorded as compute_amount's, to show on the card when the result is not an amount the user wrote ("0.02 / 4"
      // for "a quarter of 0.02"); one the user typed ("1/1000 ETH") is still read from their words first.
      onFormula?.(raw);
      continue;
    }
    return {
      kind: "unclear",
      outcome: {
        kind: "clarification",
        missing: ["amount"],
        questions: [`The amount "${raw}" does not work out to an exact amount, and ETHPS never rounds one. Ask the user to type the amount in digits, with a dot as the decimal point.`],
        reasons: [{ field: "amount", code: "AMOUNT_UNCLEAR", why: `"${raw}" does not work out to an exact amount, and ETHPS never rounds one.` }],
      },
    };
  }
  return { kind: "ok", args: out ?? args };
}

/**
 * An amount argument written with a comma, read with the reader's own number rules (layer/reader.ts readNumber):
 * one reading ("0,5" → 0.5, "1,000" → 1000) replaces it; several ("0,055": 0.055 or 55) ask the user, with buttons.
 * `keys` and `unitOf`: the amount arguments and their units (a transfer's by default; a swap passes its own).
 */
export function amountsWithCommas(
  args: unknown,
  keys: readonly string[] = COMMA_AMOUNTS,
  unitOf: (key: string, a: Record<string, unknown>) => string | null = transferUnit,
): { kind: "ok"; args: unknown } | { kind: "unclear"; outcome: Exclude<EvaluateResult, Evaluation> } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { kind: "ok", args };
  const a = args as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const key of keys) {
    const v = a[key];
    if (typeof v !== "string" || !/^\s*\d[\d.,]*\s*$/.test(v) || !v.includes(",")) continue;
    const raw = v.trim();
    const read = readNumber(raw);
    if (read.kind === "value" && read.decimal !== null) {
      out ??= { ...a };
      out[key] = read.decimal;
      continue;
    }
    const options = read.kind === "unclear" ? read.options : [];
    const unit = unitOf(key, a);
    const choices = unit === null ? [] : options.slice(0, 4).map((o) => ({ label: `${o} ${unit}`, reply: clarifiedAmount(raw, `${o} ${unit}`) }));
    const question = choices.length
      ? `The user wrote the amount as "${raw}", which can mean ${choices.map((c) => c.label).join(" or ")}. ETHPS does not guess amounts, and the page shows the user these readings as buttons: the card asks the user to pick one or type the amount again, so do not ask it yourself.`
      : `The user wrote the amount as "${raw}", which is not a number ETHPS can read. Ask the user to type the amount again with a dot as the decimal point.`;
    return {
      kind: "unclear",
      outcome: {
        kind: "clarification",
        missing: ["amount"],
        questions: [question],
        reasons: [{ field: "amount", code: "AMOUNT_UNCLEAR", why: `You wrote "${raw}", which can be read more than one way.`, ...(choices.length ? { choices } : {}) }],
      },
    };
  }
  return { kind: "ok", args: out ?? args };
}

