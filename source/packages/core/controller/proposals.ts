import { MAX_BATCH_CALLS, MAX_REQUEST_PAYMENTS } from "../batch/batch.js";
import { z } from "zod";
import { formatEther } from "ethers";
import type { Address } from "../wallet/types.js";
import { AccessLayerError, toErrorInfo } from "../../shared/errors/errors.js";
import { approvalDigest } from "../authorization/approval.js";
import {
  DIRECT_FORM_VERSION,
  swapFormToArgs,
  type UserSwapForm,
  type UserTransferForm,
} from "../intent/form.js";
import type { FieldProvenance, IntentLayer } from "../intent/layer.js";
import { paidOnceAlready, type AutomaticPayment } from "../validation/automation.js";
import type { Grant } from "../permissions/grant.js";
import { hasFailure, type CheckResult } from "../validation/checks.js";
import {
  ACTIVE_STATES,
  type ProposalIntent,
  type ProposalRecord,
  type ProposalState,
  type RecipientSource,
} from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import { ProposalRules } from "./rules.js";
import type {
  TransferReview,
  BatchReview,
  GroupOutcome,
  BatchRecord,
  ProposeOutcome,
  CheckOutcome,
  TransactionPreview,
  AccessControllerOptions,
  Evaluation,
  EvaluateResult,
} from "./types.js";
import {
  PAIR_PARTNER_STOPPED,
  BEING_SENT_NO_CANCEL,
  PAUSED_MESSAGE,
  WITHDRAWN_BLOCKED_TURN,
  WITHDRAWN_FAILED_TURN,
  WITHDRAWN_STOPPED_TURN,
  WITHDRAWN_AT_REQUEST,
  STATE_WORDS,
} from "./messages.js";
import { TransferChecks } from "./proposal-checks/transfer-checks.js";
import { SwapChecks } from "./proposal-checks/swap-checks.js";
import type { RejectionPause } from "./pause.js";
import type { BudgetGuard } from "./budget-guard.js";

export interface ProposalsOptions {
  /** The open chat's id (AccessControllerOptions.currentChat). */
  readonly currentChat?: () => string | undefined;
  readonly budget: BudgetGuard;
  /** The rejection pause: new proposals from the agent stop while it holds (pause.ts). */
  readonly pause: RejectionPause;
  readonly automation: AccessControllerOptions["automation"];
  readonly batches: Map<string, BatchRecord>;
  readonly inFlight: Set<string>;
  readonly intent: IntentLayer;
  readonly ledger: ProposalLedger;
  readonly newId: () => string;
  readonly now: () => number;
  readonly reviews: ReviewBuilder;
  readonly rules: ProposalRules;
  readonly swapChecks: SwapChecks;
  readonly transferChecks: TransferChecks;
  readonly ttl: number;
  readonly automationDecision: (intent: ProposalIntent, ctx: { chat?: string | undefined; recipientSource: RecipientSource; provenance: readonly FieldProvenance[]; confirmations: number; checks: readonly CheckResult[]; account: Address | null }, excludeId?: string) => Promise<{ decision: NonNullable<ProposalRecord["automation"]>; grant: Grant | null; payment: AutomaticPayment | null } | undefined>;
  readonly createBatch: (ids: readonly string[], createdBy: BatchRecord["createdBy"]) => Promise<BatchReview>;
  readonly getReview: (id: string) => TransferReview;
}

/**
 * Turning a request into a proposal (#102): check and propose transfers, swaps, revokes and groups,
 * from the agent or from the user's Direct form; cancel and withdraw them. Also the rejection pause:
 * too many proposals rejected by checks in a short time pause new ones from the agent until the user
 * resumes them. Proposing never approves or sends anything.
 */
export class Proposals {
  readonly #budget: BudgetGuard;
  readonly #pause: RejectionPause;
  readonly #automation: AccessControllerOptions["automation"];
  readonly #batches: Map<string, BatchRecord>;
  readonly #inFlight: Set<string>;
  readonly #intent: IntentLayer;
  readonly #ledger: ProposalLedger;
  readonly #newId: () => string;
  readonly #currentChat: (() => string | undefined) | undefined;
  readonly #now: () => number;
  readonly #reviews: ReviewBuilder;
  readonly #rules: ProposalRules;
  readonly #swapChecks: SwapChecks;
  readonly #transferChecks: TransferChecks;
  readonly #ttl: number;
  readonly #automationDecision: (intent: ProposalIntent, ctx: { chat?: string | undefined; recipientSource: RecipientSource; provenance: readonly FieldProvenance[]; confirmations: number; checks: readonly CheckResult[]; account: Address | null }, excludeId?: string) => Promise<{ decision: NonNullable<ProposalRecord["automation"]>; grant: Grant | null; payment: AutomaticPayment | null } | undefined>;
  readonly #createBatch: (ids: readonly string[], createdBy: BatchRecord["createdBy"]) => Promise<BatchReview>;
  readonly #getReview: (id: string) => TransferReview;

  constructor(options: ProposalsOptions) {
    this.#budget = options.budget;
    this.#pause = options.pause;
    this.#automation = options.automation;
    this.#batches = options.batches;
    this.#inFlight = options.inFlight;
    this.#intent = options.intent;
    this.#ledger = options.ledger;
    this.#newId = options.newId;
    this.#currentChat = options.currentChat;
    this.#now = options.now;
    this.#reviews = options.reviews;
    this.#rules = options.rules;
    this.#swapChecks = options.swapChecks;
    this.#transferChecks = options.transferChecks;
    this.#ttl = options.ttl;
    this.#automationDecision = options.automationDecision;
    this.#createBatch = options.createBatch;
    this.#getReview = options.getReview;
  }

  /* ---------------------------------------------------------------- proposals (agent-callable) */

  /** Dry-run: runs every check and returns a non-signed preview. Stores nothing. */
  async checkTransfer(args: unknown): Promise<CheckOutcome> {
    return this.#checkOutcome(this.#withBudget(await this.#transferChecks.evaluate(args, "check")));
  }

  /**
   * Before several proposeTransfer calls of one model step: asks the judge about all of them in one call (see
   * TransferChecks.primeJudges). Creates nothing. The returned function drops answers no proposal used.
   */
  async primeTransferJudges(argsList: readonly unknown[]): Promise<() => void> {
    return this.#transferChecks.primeJudges(argsList);
  }

  /** As primeTransferJudges, for several proposeSwap calls of one model step (SwapChecks.primeJudges). */
  async primeSwapJudges(argsList: readonly unknown[]): Promise<() => void> {
    return this.#swapChecks.primeJudges(argsList);
  }

  /** Creates a reviewable proposal. It is never executable without the trusted UI's approval. */
  async proposeTransfer(args: unknown): Promise<ProposeOutcome> {
    if (this.#pause.paused) return pausedOutcome();
    return this.#proposeOutcome(this.#withBudget(await this.#transferChecks.evaluate(args, "propose")), "agent");
  }

  /* ---------------------------------------------------------------- the user's own form (trusted UI only) */

  /**
   * Direct mode (issue #22): dry-run of a transfer the user entered in the app's form, with no model.
   * Same normaliser and same checks as `checkTransfer`; the values are recorded as the user's own.
   * Not on the agent port.
   */
  async checkTransferFromUser(form: UserTransferForm): Promise<CheckOutcome> {
    return this.#checkOutcome(this.#withBudget(await this.#transferChecks.evaluate(form, "check", form)));
  }

  /**
   * Direct mode (issue #22): a reviewable proposal from the app's form. It follows every rule a
   * model's proposal follows (checks, pause after repeated rejections, first-time recipient wait,
   * the user's approval, revalidation, the wallet's own prompt); only where the values came from
   * differs. Not on the agent port.
   */
  async proposeTransferFromUser(form: UserTransferForm): Promise<ProposeOutcome> {
    if (this.#pause.paused) return pausedOutcome();
    return this.#proposeOutcome(this.#withBudget(await this.#transferChecks.evaluate(form, "propose", form)), "form");
  }

  /**
   * Dry-run of a Uniswap swap (ETH or a listed token on each side): quotes on-chain, applies the
   * policy's slippage and runs every check. Stores nothing. When a token swap first needs the
   * router's permission, the preview describes that approval.
   */
  async checkSwap(args: unknown): Promise<CheckOutcome> {
    return this.#swapCheckOutcome(this.#withBudget(await this.#swapChecks.evaluateSwap(args, this.#now(), { purpose: "check" })));
  }

  /**
   * Creates a reviewable swap proposal. The agent supplies only the assets and the amount; the
   * quote, minimum output, recipient (the user) and deadline are set here. A swap that pays with a
   * token whose router allowance is too low becomes an approval proposal for exactly the amount;
   * the agent proposes the swap again once that is confirmed. Never executable without the trusted
   * UI's approval.
   */
  async proposeSwap(args: unknown): Promise<ProposeOutcome> {
    if (this.#pause.paused) return pausedOutcome();
    const now = this.#now();
    return this.#swapProposeOutcome(this.#withBudget(await this.#swapChecks.evaluateSwap(args, now, { pair: true, purpose: "propose" })), now);
  }

  /**
   * Direct mode (issue #22): dry-run of a swap the user entered in the app's form, with no model.
   * Exactly `checkSwap` (same normaliser, quote, slippage, fair-price and other checks); the result is
   * only tagged as the user's. Not on the agent port.
   */
  async checkSwapFromUser(form: UserSwapForm): Promise<CheckOutcome> {
    return this.#swapCheckOutcome(this.#withBudget(fromForm(await this.#swapChecks.evaluateSwap(swapFormToArgs(form), this.#now(), { user: true }))));
  }

  /**
   * Direct mode (issue #22): a swap proposal from the app's form. Exactly `proposeSwap`, including the
   * pause and, for a token swap that needs the router's permission, the approval (in one group with
   * the swap when the wallet can batch); the cards record `direct-form`. Not on the agent port.
   */
  async proposeSwapFromUser(form: UserSwapForm): Promise<ProposeOutcome> {
    if (this.#pause.paused) return pausedOutcome();
    const now = this.#now();
    return this.#swapProposeOutcome(this.#withBudget(fromForm(await this.#swapChecks.evaluateSwap(swapFormToArgs(form), now, { pair: true, user: true }))), now);
  }

  /**
   * The assistant's suggestion of a group (agent port). It only arranges payments that are already
   * waiting for the user; the user still checks each payment and presses Send together, and every
   * check runs as for a group the user made.
   */
  async proposeGroup(args: unknown): Promise<GroupOutcome> {
    if (this.#pause.paused) return { status: "invalid", error: { code: "PROPOSALS_PAUSED", message: PAUSED_MESSAGE } };
    const parsed = typeof args === "object" && args !== null ? (args as { proposalIds?: unknown }).proposalIds : undefined;
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "string" || id.length === 0 || id.length > 64) || Object.keys(args as object).some((k) => k !== "proposalIds")) {
      // error-message-ok: model-facing tool argument error
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: `Give proposalIds: a list of 2 to ${MAX_REQUEST_PAYMENTS} proposal ids from this conversation.` } };
    }
    try {
      const group = await this.#createBatch(parsed as string[], "assistant");
      return {
        status: "awaiting_user_approval",
        groupId: group.batchId,
        memberIds: group.memberIds,
        canProceed: group.canProceed,
        checks: group.checks,
        message: group.request
          ? `The ${group.request.total} payments are grouped in ${group.request.pages} groups of at most ${MAX_BATCH_CALLS}, one wallet confirmation each; the next group appears once the one before it is confirmed. The user checks each payment, can untick any, and presses Send in the app; the agent cannot approve or send them.`
          : group.canProceed
          ? "The payments are grouped for one wallet confirmation. The user must check each one and press Send together in the app; the agent cannot approve or send it."
          : "The payments are grouped, but the group cannot be sent as it is; the card lists why. Tell the user.",
      };
    } catch (err) {
      return { status: "invalid", error: toErrorInfo(err) };
    }
  }

  /**
   * Several payments in one tool call (agent port): each is exactly a `proposeTransfer`, with every
   * check, and the ones waiting for the user are grouped for one confirmation. When one payment is
   * refused, the others of the call are cancelled so the user never gets half of what was asked.
   */
  async proposeBatchPayment(args: unknown): Promise<BatchPaymentOutcome> {
    const parsed = BATCH_PAYMENT_ARGS.safeParse(args);
    if (!parsed.success) {
      // error-message-ok: model-facing tool argument error
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: `Give payments: 2 to ${MAX_REQUEST_PAYMENTS} of { recipient, amount or amountUsd, token? }, and an optional reason.` } };
    }
    const { payments, reason } = parsed.data;
    // Each payment as propose_transfer's arguments: a dollar amount as its amountUsd, which pays it in ETH; a missing
    // amount, or both, is asked about or refused there exactly as for one payment.
    const argsOf = (p: (typeof payments)[number]) => {
      const token = p.token?.trim();
      const native = token === undefined || token === "" || token.toUpperCase() === "ETH";
      return {
        recipient: p.recipient,
        ...(native ? {} : { token }),
        ...(p.amount !== undefined ? (native ? { amountEth: p.amount } : { amount: p.amount }) : {}),
        ...(p.amountUsd !== undefined ? { amountUsd: p.amountUsd } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
    };
    // The chain reads are shared by every payment of the call, and one judge call covers them all, not one each.
    return this.#transferChecks.shared(async () => {
      const release = await this.#transferChecks.primeJudges(payments.map(argsOf));
      try {
        return await this.#proposeEach(payments.map(argsOf));
      } finally {
        release();
      }
    });
  }

  async #proposeEach(argsList: readonly Record<string, unknown>[]): Promise<BatchPaymentOutcome> {
    const made: string[] = [];
    const waiting: string[] = [];
    let last: Extract<ProposeOutcome, { status: "awaiting_user_approval" | "auto_authorised" }> | undefined;
    try {
      for (const [i, args] of argsList.entries()) {
        const out = await this.proposeTransfer(args);
        if (out.status === "awaiting_user_approval" || out.status === "auto_authorised") {
          last = out;
          made.push(out.review.proposalId);
          if (out.status === "awaiting_user_approval") {
            waiting.push(out.review.proposalId);
            // Its time starts once the whole batch is made, not while the rest are still being checked.
            this.#ledger.hold(out.review.proposalId);
          }
          continue;
        }
        for (const id of made) this.cancelQuietly(id, BATCH_MEMBER_REFUSED);
        const note = `Payment ${i + 1} of ${argsList.length} was not proposed, so none of them were.`;
        return "message" in out ? { ...out, message: `${note} ${out.message}` } : out.status === "needs_clarification" ? { ...out, questions: [note, ...out.questions] } : out;
      }
    } finally {
      this.#ledger.release(waiting, this.#ttl); // cancelled ones are left as they are
    }
    if (last?.status === "awaiting_user_approval") last = { ...last, review: this.#ledger.publish(this.#ledger.require(last.review.proposalId)) };
    const proposalIds = [...made];
    if (waiting.length < 2) return { ...last!, proposalIds };
    const group = await this.proposeGroup({ proposalIds: waiting });
    if (group.status === "awaiting_user_approval") return { ...group, proposalIds };
    // The cards stand on their own: the user approves each one.
    return { ...last!, proposalIds, message: `All ${made.length} payments are proposed, but they cannot be sent together (${group.error.message.replace(/\.$/, "")}). The user approves each card on its own; the agent cannot.` };
  }

  /**
   * The spending budgets (#108), checked against what was already sent. Proposals waiting for the
   * user do not count yet: the check right before sending (BudgetGuard.reserve) counts each one as it
   * goes, so several that each fit cannot all be sent.
   */
  #withBudget<T extends EvaluateResult>(ev: T): T {
    if (ev.kind !== "evaluated") return ev;
    const withChecks = (e: Evaluation): Evaluation => ({ ...e, checks: [...e.checks, ...this.#budget.check(this.#budget.spendsOf(e))] });
    const out = withChecks(ev);
    return (ev.pairedSwap ? { ...out, pairedSwap: withChecks(ev.pairedSwap) } : out) as T;
  }

  #checkOutcome(ev: EvaluateResult): CheckOutcome {
    if (ev.kind === "clarification") return { status: "needs_clarification", missing: ev.missing, questions: ev.questions, reasons: ev.reasons };
    if (ev.kind === "invalid") return { status: "invalid", error: ev.error };
    const token = this.#reviews.tokenReview(ev.intent, ev.token);
    return {
      status: hasFailure(ev.checks) ? "failed" : "passed",
      checks: ev.checks,
      preview: { ...toPreview(ev), ...(token && ev.intent.kind === "erc20_transfer" ? { token, recipient: ev.intent.recipient as Address } : {}) },
    };
  }

  /**
   * A transfer evaluation as a proposal. Only the agent's proposals count towards the conversation's
   * refusals and can be paid automatically; the Direct form's values are the user's own, entered in
   * the trusted page, so its proposals always wait for the user's approval.
   */
  async #proposeOutcome(ev: EvaluateResult, from: "agent" | "form"): Promise<ProposeOutcome> {
    const agent = from === "agent";
    if (ev.kind === "clarification") {
      // A value the user never chose, or one that contradicts them, is a sign of injection: it counts
      // towards pausing automatic payments for this conversation.
      if (agent && ev.reasons.some((r) => r.code === "NOT_CHOSEN_BY_USER" || r.code === "CONFLICTS_WITH_USER")) this.#automation?.guard.recordRefusal();
      return { status: "needs_clarification", missing: ev.missing, questions: ev.questions, reasons: ev.reasons };
    }
    if (ev.kind === "invalid") return { status: "invalid", error: ev.error };
    // An automatic payment's network fee is paid by the session key, not the account, so it does not count
    // towards the budgets (BudgetGuard.spendsOf). Whether it will be automatic is decided below, so the
    // decision sees the budgets without the fee; a payment that stays manual keeps the checks with it.
    const withoutFee = this.#withoutFeeInBudget(ev);
    const automation = agent
      ? await this.#automationDecision(ev.intent, {
          chat: this.#currentChat?.(),
          recipientSource: ev.recipientSource,
          provenance: ev.provenance,
          confirmations: ev.confirmations.length,
          checks: withoutFee.checks,
          account: ev.account,
        })
      : undefined;
    const final = automation?.decision.mode === "automatic" ? withoutFee : ev;
    if (agent && hasFailure(final.checks)) this.#automation?.guard.recordRefusal();
    return this.createProposal(final, this.#now(), automation?.decision);
  }

  /** `ev` with its budget checks (#withBudget) worked out again without the network fee. */
  #withoutFeeInBudget(ev: Evaluation): Evaluation {
    if (!ev.checks.some((x) => x.id === "policy_budget")) return ev;
    return { ...ev, checks: [...ev.checks.filter((x) => x.id !== "policy_budget"), ...this.#budget.check(this.#budget.spendsOf(ev, { fee: false }))] };
  }

  #swapCheckOutcome(ev: EvaluateResult): CheckOutcome {
    if (ev.kind === "clarification") return { status: "needs_clarification", missing: ev.missing, questions: ev.questions, reasons: ev.reasons };
    if (ev.kind === "invalid") return { status: "invalid", error: ev.error };
    const swap = ev.intent.kind === "uniswap_swap" ? this.#reviews.swapReview(ev.intent, ev.transaction) : undefined;
    const approval = ev.intent.kind === "erc20_approve" ? this.#reviews.approvalReview(ev.intent, ev.transaction) : undefined;
    return {
      status: hasFailure(ev.checks) ? "failed" : "passed",
      checks: ev.checks,
      preview: { ...toPreview(ev), ...(swap ? { swap } : {}), ...(approval ? { approval } : {}) },
    };
  }

  async #swapProposeOutcome(ev: EvaluateResult, now: number): Promise<ProposeOutcome> {
    if (ev.kind === "clarification") return { status: "needs_clarification", missing: ev.missing, questions: ev.questions, reasons: ev.reasons };
    if (ev.kind === "invalid") return { status: "invalid", error: ev.error };
    if (!ev.pairedSwap) return this.createProposal(ev, now);

    // The approval and its swap, as one group: one confirmation, both or neither.
    const approvalOut = this.createProposal(ev, now);
    if (approvalOut.status !== "awaiting_user_approval") return approvalOut;
    const swapOut = this.createProposal(ev.pairedSwap, now);
    const approvalId = approvalOut.review.proposalId;
    if (swapOut.status !== "awaiting_user_approval") {
      this.cancelQuietly(approvalId, "Its swap could not be proposed, so this approval was cancelled too.");
      return swapOut;
    }
    const swapId = swapOut.review.proposalId;
    const approval = this.#ledger.require(approvalId);
    approval.pairedSwapId = swapId;
    this.#ledger.save(approval);
    const swap = this.#ledger.require(swapId);
    swap.pairedApprovalId = approvalId;
    this.#ledger.save(swap);
    try {
      const group = await this.#createBatch([approvalId, swapId], "app");
      return {
        status: "awaiting_user_approval",
        review: this.#ledger.publish(this.#ledger.require(swapId)),
        groupId: group.batchId,
        message: `Uniswap first needs permission to take exactly ${approvalOut.review.approval?.amount ?? "the amount"} ${approvalOut.review.approval?.token.symbol ?? "tokens"}. The app put that approval and the swap in one group: the user presses Send together once, and both happen in one transaction or neither does. The agent cannot approve or send it. Do not propose the swap again.`,
      };
    } catch {
      // The wallet stopped offering batches in between: fall back to the approval first.
      this.unpair(approvalId, swapId);
      this.cancelQuietly(swapId, "Your wallet cannot send the approval and the swap together, so the approval comes first; ask for the swap again once it is confirmed.");
      return { ...approvalOut, review: this.#getReview(approvalId) };
    }
  }

  createProposal(ev: Evaluation, now: number, decided?: NonNullable<ProposalRecord["automation"]>): ProposeOutcome {
    // Another proposal may have tripped the pause while this one was being evaluated.
    if (this.#pause.paused) return pausedOutcome();
    const failed = hasFailure(ev.checks);
    const chat = this.#currentChat?.();
    // The automatic-mode decision was made before an await; proposals of one turn may have been decided together.
    // Checked again here, where nothing runs in between until the record is saved: the first is paid, the rest are cards.
    const automation = decided?.mode === "automatic" && identicalPaidInChat(this.#ledger.values(), ev.intent, chat) ? paidOnceAlready(decided) : decided;
    // The same request proposed again while its card is still open: that card, not a second one. A request the user
    // made again in another message gets its own card (with a warning below): two identical payments may be meant.
    const open = failed || automation || ev.claim === undefined
      ? undefined
      : this.#ledger.values().find((r) => r.state === "awaiting_user_approval" && r.claim === ev.claim && sameRequest(r.intent, ev.intent));
    if (open) {
      return {
        status: "awaiting_user_approval",
        review: this.#getReview(open.id),
        alreadyOpen: true,
        message: `A card for exactly this ${ev.intent.kind === "uniswap_swap" ? "swap" : "payment"} is already open, and this is that card. The user reviews it and presses Proceed in the app; do not propose it again.`,
      };
    }
    const id = this.#newId();
    const turn = this.#intent.latestUserTurn?.();
    // Refused: no card stands for the user's request, so asking again is not a second payment.
    if (failed && ev.claim !== undefined) this.#intent.release?.(ev.claim);
    const automatic = !failed && automation?.mode === "automatic";
    const initial: ProposalState = failed ? "rejected_by_checks" : automatic ? "auto_authorised" : "awaiting_user_approval";
    const what = ev.intent.kind === "uniswap_swap" ? "swap" : ev.intent.kind === "erc20_approve" ? "approval" : ev.intent.kind === "erc20_revoke" ? "revoke" : "transfer";
    const record: ProposalRecord = {
      id,
      ...(chat ? { chat } : {}),
      state: initial,
      createdAt: now,
      expiresAt: now + this.#ttl,
      intent: ev.intent,
      recipientSource: ev.recipientSource,
      ...(ev.recipientName !== undefined ? { recipientName: ev.recipientName } : {}),
      provenance: ev.provenance,
      confirmations: ev.confirmations,
      ...(ev.asked !== undefined ? { asked: ev.asked } : {}),
      ...(ev.pastedRequest !== undefined ? { pastedRequest: ev.pastedRequest } : {}),
      // Transfers and swaps go through the intent layer; an approval or a revoke says so instead of naming a version.
      intentLayerVersion: ev.origin ?? (what === "transfer" || what === "swap" ? this.#intent.version : "none"),
      ...(ev.claim !== undefined ? { claim: ev.claim } : {}),
      ...(turn !== undefined ? { turn } : {}),
      transaction: ev.transaction,
      ...(ev.token ? { token: ev.token } : {}),
      ...(ev.conversion ? { conversion: ev.conversion } : {}),
      ...(ev.ens ? { ens: ev.ens } : {}),
      digest: approvalDigest(ev.transaction, ev.conversion),
      estimatedFeeWei: ev.estimatedFeeWei,
      checks: ev.checks,
      validatedAccount: ev.account,
      validatedChainId: ev.walletChainId,
      ...(ev.revoke?.allowanceRaw !== undefined ? { allowanceRawAtProposal: ev.revoke.allowanceRaw } : {}),
      ...(ev.revoke?.spenderType !== undefined ? { spenderType: ev.revoke.spenderType } : {}),
      warnings: ev.checks.filter((x) => x.status === "warn").map((x) => x.message),
      ...(automation && !failed ? { automation } : {}),
      history: [{ state: initial, at: now }],
    };
    if (!failed && this.#rules.isFirstPayment(record)) record.warnings.push(FIRST_TIME_RECIPIENT_WARNING);
    // intent-v13 proposals only (a claim the judge tied to a message), so older flows keep their cards as they were.
    if (!failed && (ev.claim?.includes("v13|") === true || ev.claim?.includes("v13swap|") === true)) {
      const same = this.#ledger.values().filter((r) => r.id !== id && sameRequest(r.intent, ev.intent));
      // Past payments count only from this chat: a new chat is a new request, and paying the same again later is normal.
      const here = chat === undefined ? [] : same.filter((r) => r.chat === chat);
      const swap = ev.intent.kind === "uniswap_swap";
      const thing = swap ? "swap" : "payment";
      if (here.some((r) => r.state === "submitted" || r.state === "confirmed")) {
        record.warnings.push(swap
          ? "You already sent exactly this swap (same tokens and amount) earlier in this chat. Approve only if you want to swap again."
          : "You already sent exactly this payment (same recipient and amount) earlier in this chat. Approve only if you want to pay it again.");
      } else if (here.some((r) => r.state === "reverted" || (r.state === "failed" && r.txHash !== undefined))) {
        // A failure is only what the node reported; a mined payment reported as failed must not be paid twice unseen.
        record.warnings.push(`Exactly this ${thing} was sent earlier in this chat and reported as failed. Check it in a block explorer before approving: if it went through after all, this would ${swap ? "swap" : "pay"} a second time.`);
      } else if (here.some((r) => r.state === "auto_authorised" || r.state === "session_signing" || r.state === "approved")) {
        record.warnings.push(`Exactly this ${thing}, from earlier in this chat, is being ${swap ? "swapped" : "paid"} right now. Approve only if you want to ${swap ? "swap" : "pay"} twice.`);
      } else if (here.some((r) => r.state === "wallet_requested")) {
        record.warnings.push(`A wallet request for exactly this ${thing}, from earlier in this chat, is still open. Approve only if you want to ${swap ? "swap" : "pay"} twice.`);
      } else if (same.some((r) => r.state === "awaiting_user_approval")) {
        record.warnings.push(`A card for exactly this ${thing} is already open. Approve both only if you want to ${swap ? "swap" : "pay"} twice.`);
      }
    }
    this.#ledger.save(record);
    this.#ledger.emit("intent.proposed", record);
    this.#ledger.emit(failed ? "policy.denied" : "policy.allowed", record, failed ? firstFailure(ev.checks) : undefined);
    if (automatic) this.#ledger.emit("automation.authorised", record);
    else if (!failed) this.#ledger.emit("approval.requested", record);
    const review = this.#ledger.publish(record);
    const paused = failed && this.#pause.countRejection(record, now);
    if (automatic) {
      return {
        status: "auto_authorised",
        review,
        message:
          "Within the permission the user granted in their own wallet, so the app pays this automatically when this reply ends. The agent does not send it and cannot change it. Do not say it is paid until its status is confirmed.",
      };
    }
    const notAutomatic = automation?.mode === "manual" && automation.reasons[0] ? ` Not paid automatically: ${automation.reasons[0]}` : "";
    return failed
      ? {
          status: "rejected_by_checks",
          review,
          message: `The ${what} failed deterministic checks and cannot be executed.${paused ? ` ${PAUSED_MESSAGE}` : ""}`,
        }
      : {
          status: "awaiting_user_approval",
          review,
          message: review.approval
            ? `This is not the swap yet. Uniswap's router first needs the user's permission to take exactly ${review.approval.amount} ${review.approval.token.symbol ?? "tokens"}. The user must review and press Proceed in the app; the agent cannot approve this. ${review.approval.next}`
            : review.needsTokenAcknowledgement
              ? "Checks passed, but this token is not on the app's trusted list. The user must first confirm the token in the app, then review and press Proceed; the agent cannot do either."
              : review.requiredConfirmations.length > 0
                ? confirmationMessage(review.provenance) + notAutomatic
                : `Checks passed. The user must review and press Proceed in the app; the agent cannot approve this.${notAutomatic}`,
        };
  }

  cancelQuietly(id: string, reason: string): void {
    const r = this.#ledger.get(id);
    if (!r || !ACTIVE_STATES.includes(r.state)) return;
    this.#ledger.transition(r, "cancelled", reason);
    this.#ledger.publish(r);
  }

  unpair(approvalId: string | undefined, swapId: string | undefined): void {
    for (const id of [approvalId, swapId]) {
      const r = id !== undefined ? this.#ledger.get(id) : undefined;
      if (!r) continue;
      delete r.pairedSwapId;
      delete r.pairedApprovalId;
      this.#ledger.publish(r);
    }
  }

  cancel(id: string): TransferReview {
    const record = this.#ledger.require(id);
    // A payment being sent right now (alone, in a group or automatically) cannot be cancelled: the
    // sending code holds its own copy and would overwrite the cancellation.
    if (this.#inFlight.has(id)) throw new AccessLayerError("DUPLICATE_EXECUTION", BEING_SENT_NO_CANCEL);
    if (!ACTIVE_STATES.includes(record.state)) throw new AccessLayerError("INVALID_STATE", `This is already ${STATE_WORDS[record.state]}, so it cannot be cancelled.`);
    // error-message-ok: the history entry of a cancel the user made, not an error
    this.#ledger.transition(record, "cancelled", "Cancelled by the user.");
    this.#ledger.emit("approval.rejected", record, "user_cancelled");
    const review = this.#ledger.publish(record);
    const partnerId = record.pairedSwapId ?? record.pairedApprovalId;
    if (partnerId !== undefined) this.cancelQuietly(partnerId, PAIR_PARTNER_STOPPED);
    return review;
  }

  /**
   * Withdraws a proposal created during a chat turn that a guardrail then blocked: the turn is
   * suspect, so what it set up must not stay approvable. Trusted UI only (not on the agent port).
   * A proposal that is no longer active, or is being executed right now, is left as it is.
   */
  withdrawFromBlockedTurn(id: string): TransferReview {
    return this.#withdraw(id, "TURN_BLOCKED", WITHDRAWN_BLOCKED_TURN, "agent_turn_blocked");
  }

  /** Like withdrawFromBlockedTurn, for a chat turn the user stopped before it ended. */
  withdrawFromStoppedTurn(id: string): TransferReview {
    return this.#withdraw(id, "TURN_STOPPED", WITHDRAWN_STOPPED_TURN, "user_stopped_turn");
  }

  /** Like withdrawFromBlockedTurn, for a chat turn that failed before it ended (the model or chat server did not answer). */
  withdrawFromFailedTurn(id: string): TransferReview {
    return this.#withdraw(id, "TURN_FAILED", WITHDRAWN_FAILED_TURN, "agent_turn_failed");
  }

  /**
   * The assistant withdraws a card because the user asked it to (revoke_proposal). Only one that still
   * waits for the user, or is due to be paid automatically; a group it is in ends with it.
   */
  withdrawAtUserRequest(id: string): TransferReview {
    const record = this.#ledger.require(id);
    if ((record.state !== "awaiting_user_approval" && record.state !== "auto_authorised") || this.#inFlight.has(id)) {
      const state = this.#inFlight.has(id) ? STATE_WORDS.wallet_requested : STATE_WORDS[record.state];
      // error-message-ok: for the model only (revoke_proposal); the user sees the card itself
      throw new AccessLayerError("INVALID_STATE", `This card is ${state}, so it can no longer be withdrawn. Nothing was changed; tell the user its state.`);
    }
    return this.#withdraw(id, "WITHDRAWN_AT_REQUEST", WITHDRAWN_AT_REQUEST, "withdrawn_at_user_request");
  }

  #withdraw(id: string, code: "TURN_BLOCKED" | "TURN_STOPPED" | "TURN_FAILED" | "WITHDRAWN_AT_REQUEST", message: string, reasonCode: string): TransferReview {
    const record = this.#ledger.require(id);
    if (!ACTIVE_STATES.includes(record.state) || this.#inFlight.has(id)) return this.#reviews.toReview(record);
    this.#ledger.fail(record, "cancelled", code, message);
    this.#ledger.emit("approval.rejected", record, reasonCode);
    const partnerId = record.pairedSwapId ?? record.pairedApprovalId;
    if (partnerId !== undefined && !this.#inFlight.has(partnerId)) this.cancelQuietly(partnerId, message);
    for (const batch of this.#batches.values()) {
      if (batch.state === "awaiting_user_approval" && batch.memberIds.includes(id)) batch.state = "dissolved";
    }
    return this.#reviews.toReview(record);
  }
}

/** Tags an evaluation as entered in the Direct form (issue #22); everything else is unchanged. */
function fromForm(ev: EvaluateResult): EvaluateResult {
  if (ev.kind !== "evaluated") return ev;
  // A token swap's approval comes with its swap when they go as one group: both are the user's.
  return { ...ev, origin: DIRECT_FORM_VERSION, ...(ev.pairedSwap ? { pairedSwap: { ...ev.pairedSwap, origin: DIRECT_FORM_VERSION } } : {}) };
}

const BATCH_PAYMENT_ARGS = z
  .object({
    payments: z
      .array(
        z
          .object({ recipient: z.string().min(1).max(128), amount: z.string().min(1).max(80).optional(), amountUsd: z.string().min(1).max(40).optional(), token: z.string().max(64).optional() })
          .strict(),
      )
      .min(2)
      .max(MAX_REQUEST_PAYMENTS),
    reason: z.string().max(240).optional(),
  })
  .strict();
export type BatchPaymentOutcome = (ProposeOutcome | GroupOutcome) & { readonly proposalIds?: readonly string[] };
const BATCH_MEMBER_REFUSED = "Another payment asked for together with this one was refused, so this one was cancelled too. Ask for the payments again once the refused one is fixed.";

export function pausedOutcome(): ProposeOutcome {
  return { status: "invalid", error: { code: "PROPOSALS_PAUSED", message: PAUSED_MESSAGE } };
}

const FIRST_TIME_RECIPIENT_WARNING = "First payment to this address in this app. Compare every character with the address the recipient gave you before you approve.";

/**
 * What the agent is told when the card asks the user to confirm values. It names the real reason, taken
 * from the layer's sources, so the agent does not pass a wrong explanation on to the user.
 */
function confirmationMessage(provenance: readonly FieldProvenance[]): string {
  const kinds = new Set(provenance.filter((p) => p.decision === "confirm").flatMap((p) => p.sources.map((s) => s.kind)));
  const why = [
    ...(kinds.has("document") ? ["some come from a document the user shared"] : []),
    ...(kinds.has("reading") ? ["some are your reading of a message in which the user changed their own request, which code could not check"] : []),
    ...(kinds.has("computed") ? ["the amount was worked out with compute_amount, and the user checks the formula on the card"] : []),
  ];
  return (
    `Checks passed, but the card asks the user to confirm some values themselves: ${why.join("; ") || "they are not in the user's own words"}. ` +
    "The user must tick each of them on the card, then press Proceed; the agent cannot do either."
  );
}

function firstFailure(checks: readonly CheckResult[]): string | undefined {
  return checks.find((x) => x.status === "fail")?.id;
}

function toPreview(ev: Evaluation): TransactionPreview {
  const tx = ev.transaction;
  return {
    from: tx.from,
    to: tx.to,
    valueWei: tx.value.toString(),
    valueEth: formatEther(tx.value),
    chainId: tx.chainId,
    data: tx.data,
    ...(tx.gasLimit !== undefined ? { gasLimit: tx.gasLimit.toString() } : {}),
    ...(ev.estimatedFeeWei !== null ? { estimatedFeeWei: ev.estimatedFeeWei.toString() } : {}),
  };
}


/**
 * States in which a proposal may already have moved money, or is about to. A reverted payment counts: its receipt is
 * one node's word, and a node that lies "reverted" about a mined payment must not get it paid a second time (AU-006).
 * A failed one counts only once it has a transaction hash (it may have been broadcast).
 */
const MAY_HAVE_PAID: ReadonlySet<ProposalState> = new Set(["auto_authorised", "session_signing", "approved", "wallet_requested", "submitted", "confirmed", "reverted"]);

export function mayHavePaid(r: ProposalRecord): boolean {
  return MAY_HAVE_PAID.has(r.state) || (r.state === "failed" && r.txHash !== undefined);
}

/**
 * An identical payment (sameRequest) from this chat that has been paid or started (`mayHavePaid`). With no chat
 * known, every chat counts. Whatever the model or the judge said, a payment is paid without a click at most once
 * per chat: a repeat is a card (AU-001).
 */
export function identicalPaidInChat(records: Iterable<ProposalRecord>, intent: ProposalRecord["intent"], chat: string | undefined, excludeId?: string): ProposalRecord | undefined {
  for (const r of records) {
    if (r.id === excludeId || (chat !== undefined && r.chat !== chat)) continue;
    if (mayHavePaid(r) && sameRequest(r.intent, intent)) return r;
  }
  return undefined;
}

/**
 * GroundContext.paidIn: the turn in which this chat's newest proposal for exactly this payment or swap was made, when
 * it may have paid (`mayHavePaid`). `key` is an intent-v13 claim without its cited message; a proposal's claim is that
 * key, or the key and the turn of the message the judge cited. With no chat known, every chat counts (#493).
 */
export function paidInTurn(records: Iterable<ProposalRecord>, key: string, chat: string | undefined): string | undefined {
  let newest: ProposalRecord | undefined;
  for (const r of records) {
    if (r.turn === undefined || r.claim === undefined || (chat !== undefined && r.chat !== chat)) continue;
    if (r.claim !== key && !r.claim.startsWith(`${key}|`)) continue;
    if (mayHavePaid(r) && (newest === undefined || r.createdAt >= newest.createdAt)) newest = r;
  }
  return newest?.turn;
}

/** The same transfer or the same swap (#362). Never true for approvals or revokes. */
export function sameRequest(a: ProposalRecord["intent"], b: ProposalRecord["intent"]): boolean {
  return sameTransfer(a, b) || sameSwap(a, b);
}

/**
 * Exactly the same swap as the user asked for it: chain, pay and receive tokens, mode and the fixed amount (#362).
 * The quote, and so the minimum or maximum, is left out: it moves between two calls, and the same request
 * proposed again a block later is still the same swap. The swapped tokens always go to the wallet itself.
 */
export function sameSwap(a: ProposalRecord["intent"], b: ProposalRecord["intent"]): boolean {
  if (a.kind !== "uniswap_swap" || b.kind !== "uniswap_swap") return false;
  if (a.chainId !== b.chainId || a.tokenIn.toLowerCase() !== b.tokenIn.toLowerCase() || a.tokenOut.toLowerCase() !== b.tokenOut.toLowerCase()) return false;
  if (a.mode === "exact_input" && b.mode === "exact_input") return a.amountInRaw === b.amountInRaw;
  if (a.mode === "exact_output" && b.mode === "exact_output") return a.amountOutRaw === b.amountOutRaw;
  return false;
}

/** Exactly the same transfer: kind, recipient, token and amount. Never true for swaps, approvals or revokes. */
export function sameTransfer(a: ProposalRecord["intent"], b: ProposalRecord["intent"]): boolean {
  if (a.kind === "native_transfer" && b.kind === "native_transfer") return a.recipient.toLowerCase() === b.recipient.toLowerCase() && a.amountWei === b.amountWei;
  if (a.kind === "erc20_transfer" && b.kind === "erc20_transfer") {
    return a.recipient.toLowerCase() === b.recipient.toLowerCase() && a.token.toLowerCase() === b.token.toLowerCase() && a.amountRaw === b.amountRaw;
  }
  return false;
}
