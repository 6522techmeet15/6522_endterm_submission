import { ZeroAddress } from "ethers";
import type { Address, Hex } from "../wallet/types.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { AccessLayerError, toErrorInfo } from "../../shared/errors/errors.js";
import type { FieldProvenance } from "../intent/layer.js";
import type { AddressBook } from "../permissions/address-book.js";
import {
  AUTOMATIC_CANCEL_WINDOW_MS,
  automationChecks,
  automationReasons,
  type AutomaticPayment,
  type AutomaticPayOutcome,
} from "../validation/automation.js";
import type { Grant } from "../permissions/grant.js";
import { hasFailure, type CheckResult } from "../validation/checks.js";
import type { ProposalIntent, ProposalRecord, RecipientSource } from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import { ProposalRules } from "./rules.js";
import type { TransferReview, PreparedAutomatic, AccessControllerOptions } from "./types.js";
import {
  HELD_FOR_USER,
  WALLET_CONTEXT_CHANGED,
  CHANGED_SINCE_CHECKED,
  FINAL_CHECK_FAILED,
  STATE_WORDS,
} from "./messages.js";
import type { FinalChecks } from "./proposal-checks/final-checks.js";
import { identicalPaidInChat } from "./proposals.js";
import { ReceiptTracker } from "./tracking.js";
import { sameAddress } from "../wallet/address.js";
import type { BudgetGuard } from "./budget-guard.js";

export interface AutomaticPaymentsOptions {
  readonly budget: BudgetGuard;
  readonly addressBook: AddressBook;
  readonly automation: AccessControllerOptions["automation"];
  /** The checks run right before any send; an automatic payment gets the same ones. */
  readonly finalChecks: FinalChecks;
  readonly inFlight: Set<string>;
  readonly ledger: ProposalLedger;
  readonly network: NetworkConfig;
  readonly now: () => number;
  readonly reviews: ReviewBuilder;
  readonly rules: ProposalRules;
  readonly tracking: ReceiptTracker;
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Payments made without a click, under a MetaMask permission the user granted (#102): whether a
 * proposal may be paid automatically (the user's automation policy and the conversation guard), then
 * prepare, pay and settle it, alone or with others in one group. Anything that does not qualify goes
 * back to its card for the user's own approval.
 */
export class AutomaticPayments {
  readonly #addressBook: AddressBook;
  readonly #budget: BudgetGuard;
  readonly #automation: AccessControllerOptions["automation"];
  readonly #finalChecks: FinalChecks;
  readonly #inFlight: Set<string>;
  readonly #ledger: ProposalLedger;
  readonly #network: NetworkConfig;
  readonly #now: () => number;
  readonly #reviews: ReviewBuilder;
  readonly #rules: ProposalRules;
  readonly #tracking: ReceiptTracker;
  readonly #sleep: (ms: number) => Promise<void>;
  /** Payments waiting out their cancel window (#cancelWindow). */
  readonly #waiting = new Set<string>();

  constructor(options: AutomaticPaymentsOptions) {
    this.#addressBook = options.addressBook;
    this.#budget = options.budget;
    this.#automation = options.automation;
    this.#finalChecks = options.finalChecks;
    this.#inFlight = options.inFlight;
    this.#ledger = options.ledger;
    this.#network = options.network;
    this.#now = options.now;
    this.#sleep = options.sleep;
    this.#reviews = options.reviews;
    this.#rules = options.rules;
    this.#tracking = options.tracking;
  }

  /**
   * Pays an automatic proposal with the session key, inside the user's on-chain permission.
   * Trusted UI only (never on the agent port); the page calls it when the chat turn that proposed
   * the transfer has ended. Everything is checked again first: the normal checks, the intent layer
   * and every automatic-mode rule against fresh chain state. If an automatic-mode rule no longer
   * holds, or the permission's contracts refuse the payment, the proposal becomes a normal review
   * card for the user instead; nothing is sent.
   */
  async executeAutomatic(id: string): Promise<TransferReview> {
    if (this.#inFlight.has(id) || this.#waiting.has(id)) throw new AccessLayerError("DUPLICATE_EXECUTION", "This is already being sent. Wait for it to finish.");
    const due = this.#ledger.require(id).state === "auto_authorised";
    await this.#cancelWindow([id]);
    if (this.#inFlight.has(id)) throw new AccessLayerError("DUPLICATE_EXECUTION", "This is already being sent. Wait for it to finish.");
    // Stopped during the window ("Don't send"): its card, as executeAutomaticGroup gives it.
    if (due && this.#ledger.require(id).state !== "auto_authorised") return this.#reviews.toReview(this.#ledger.require(id));
    this.#inFlight.add(id);
    try {
      return await this.#executeAutomatic(id);
    } finally {
      this.#inFlight.delete(id);
    }
  }

  async #executeAutomatic(id: string): Promise<TransferReview> {
    const prepared = await this.#prepareAutomatic(this.#ledger.require(id));
    return "grant" in prepared ? this.#payPrepared(prepared) : prepared;
  }

  /**
   * Steps 1 and 2 of an automatic payment: every normal check and every automatic-mode rule again,
   * against fresh state. Returns what to pay, or the review if it became a normal card. Throws (and
   * records why) when the proposal itself no longer holds.
   */
  async #prepareAutomatic(record: ProposalRecord, options: { readonly userAllowedAlone?: boolean } = {}): Promise<PreparedAutomatic | TransferReview> {
    if (record.state !== "auto_authorised") throw new AccessLayerError("INVALID_STATE", `This is ${STATE_WORDS[record.state]}, not set to pay automatically, so it cannot be paid automatically. Approve it on its card instead.`);
    // Held after a refused combined payment: only the user's explicit answer releases it.
    if (record.heldForUser && !options.userAllowedAlone) throw new AccessLayerError("INVALID_STATE", HELD_FOR_USER);
    const auto = this.#automation;
    if (!auto) return this.#tracking.toManual(record, ["Automatic payments are not set up in this app."]);
    this.#ledger.assertNotExpired(record);
    const intent = record.intent;
    if ((intent.kind !== "native_transfer" && intent.kind !== "erc20_transfer") || !this.#rules.transactionIntact(record)) {
      this.#ledger.fail(record, "invalidated", "APPROVAL_MISMATCH", CHANGED_SINCE_CHECKED);
      throw new AccessLayerError("APPROVAL_MISMATCH", CHANGED_SINCE_CHECKED);
    }

    // 1. The normal checks, against live state, exactly as before a manual send.
    const tx = record.transaction;
    const { state, checks } = await this.#finalChecks.finalChecks(record);
    // `record` is a copy taken before these reads: a cancel or invalidation meanwhile must win (#404).
    this.#ledger.assertStateUnchanged(record);
    const contextChanged = !state.account || !sameAddress(state.account, tx.from) || state.walletChainId !== tx.chainId;
    if (hasFailure(checks) || contextChanged) {
      const details = checks.filter((x) => x.status === "fail").map((x) => x.message);
      if (contextChanged) details.unshift(WALLET_CONTEXT_CHANGED);
      this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, details);
      throw new AccessLayerError("REVALIDATION_FAILED", FINAL_CHECK_FAILED, details);
    }

    // 2. Every automatic-mode rule again, with fresh permission state.
    const decision = await this.automationDecision(
      intent,
      { chat: record.chat, recipientSource: record.recipientSource, provenance: record.provenance, confirmations: record.confirmations.length, checks, account: state.account },
      record.id,
    );
    this.#ledger.assertStateUnchanged(record);
    if (!decision || decision.decision.mode !== "automatic" || !decision.grant || !decision.payment) {
      return this.#tracking.toManual(record, decision?.decision.reasons.length ? decision.decision.reasons : ["Automatic payments were turned off."], decision?.decision.checks);
    }
    record.automation = decision.decision;
    this.#ledger.save(record);
    return { record, grant: decision.grant, payment: decision.payment };
  }

  /** Step 3 for one payment: the session key pays; the permission's contracts decide. */
  async #payPrepared({ record, grant, payment }: PreparedAutomatic): Promise<TransferReview> {
    const auto = this.#automation!;
    // Prepared before other payments' reads in a group: the stored state must still be the one checked.
    if (this.#changedSincePrepared(record)) return this.#reviews.toReview(this.#ledger.require(record.id));

    // The spending budgets (#108) count automatic payments too, recorded as they are paid.
    const overBudget = this.#budget.reserve([{ id: record.id, spends: this.#budget.spendsOf(record) }]);
    if (overBudget !== null) {
      this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, [overBudget]);
      return this.#reviews.toReview(record);
    }

    this.#ledger.transition(record, "session_signing", "Paying automatically under the user's permission.");
    this.#ledger.emit("automation.session_signing", record);
    this.#ledger.publish(record);
    let outcome;
    try {
      outcome = await auto.executor.pay(grant, payment);
    } catch (err) {
      const info = toErrorInfo(err);
      this.#ledger.fail(record, "failed", info.code, `Automatic payment failed before it was sent: ${info.message}`);
      this.#ledger.emit("transaction.failed", record, info.code);
      return this.#reviews.toReview(record);
    }
    if (outcome.status === "refused") return this.#tracking.toManual(record, [`The permission's contracts refused it: ${outcome.reason}`]);
    return this.#settleAutomatic(record, outcome);
  }

  /** The receipt of an automatic payment decides its state (one payment or one of a group). */
  async #settleAutomatic(record: ProposalRecord, outcome: Extract<AutomaticPayOutcome, { hash: Hex }>, together = 0): Promise<TransferReview> {
    const auto = this.#automation!;
    record.txHash = outcome.hash;
    record.receipt = { status: outcome.status === "confirmed" ? "success" : "reverted", blockNumber: outcome.blockNumber, gasUsed: outcome.gasUsed };
    auto.guard.recordPayment(this.#now());
    this.#ledger.emit("transaction.broadcast", record, together ? "automatic_group" : undefined);
    if (outcome.status === "reverted") {
      this.#ledger.transition(record, "reverted", "The automatic payment reverted on-chain.");
      this.#ledger.emit("transaction.failed", record, "reverted");
      return this.#ledger.publish(record);
    }
    this.#ledger.transition(record, "confirmed", together ? `Paid automatically under the user's permission, in one transaction with ${together} other payment(s).` : "Paid automatically under the user's permission.");
    this.#ledger.emit("transaction.confirmed", record);
    await this.#tracking.verifyTokenTransfer(record);
    return this.#ledger.publish(record);
  }

  /**
   * Pays several automatic proposals (for example one chat turn's) in ONE session-key transaction,
   * all or nothing. Each is prepared exactly as `executeAutomatic` does; the hourly limit is
   * counted over all of them. If the permission's contracts refuse the combined payment (say two
   * together go over a period limit), each is paid on its own instead, so what fits is still paid
   * and the rest becomes a normal card. Trusted UI only (never on the agent port).
   */
  async executeAutomaticGroup(ids: readonly string[]): Promise<TransferReview[]> {
    const unique = [...new Set(ids)];
    if (unique.some((id) => this.#inFlight.has(id) || this.#waiting.has(id))) throw new AccessLayerError("DUPLICATE_EXECUTION", "These are already being paid. Wait for them to finish.");
    await this.#cancelWindow(unique);
    if (unique.some((id) => this.#inFlight.has(id))) throw new AccessLayerError("DUPLICATE_EXECUTION", "These are already being paid. Wait for them to finish.");
    for (const id of unique) this.#inFlight.add(id);
    try {
      const out = new Map<string, TransferReview>();
      const ready: PreparedAutomatic[] = [];
      for (const id of unique) {
        const record = this.#ledger.require(id);
        if (record.heldForUser) {
          out.set(id, this.#reviews.toReview(record)); // waiting for the user's answer; never paid from here
          continue;
        }
        if (record.state !== "auto_authorised" || !this.#automation) {
          out.set(id, record.state === "auto_authorised" ? this.#tracking.toManual(record, ["Automatic payments are not set up in this app."]) : this.#reviews.toReview(record));
          continue;
        }
        try {
          const prepared = await this.#prepareAutomatic(record);
          if ("grant" in prepared) ready.push(prepared);
          else out.set(id, prepared);
        } catch {
          out.set(id, this.#reviews.toReview(this.#ledger.require(id))); // the reason is on the proposal
        }
      }
      const auto = this.#automation;
      if (auto && ready.length > 0) {
        const policy = auto.policy();
        const room = Math.max(0, policy.maxPerHour - auto.guard.paymentsInLastHour(this.#now()));
        for (const p of ready.splice(room)) {
          out.set(p.record.id, this.#tracking.toManual(p.record, [`Together with the others this would be more than ${policy.maxPerHour} automatic payments in an hour. Approve it yourself on the card, or wait until the hour has passed.`]));
        }
      }
      if (auto && ready.length > 1 && auto.executor.payMany) {
        for (const r of await this.#payPreparedTogether(ready)) out.set(r.proposalId, r);
      } else {
        for (const p of ready) out.set(p.record.id, await this.#payPrepared(p));
      }
      return unique.map((id) => out.get(id) ?? this.#reviews.toReview(this.#ledger.require(id)));
    } finally {
      for (const id of unique) this.#inFlight.delete(id);
    }
  }

  /**
   * The cancel window (AU-008): each payment still set to pay automatically waits, with its card showing when it will
   * be signed and "Don't send", before anything is prepared or signed. It is not in flight while it waits, so the
   * user's cancel goes through; afterwards every payment is read again from the ledger, and only those still set to
   * pay automatically go on (the callers check each state).
   */
  async #cancelWindow(ids: readonly string[]): Promise<void> {
    const ms = this.#automation?.cancelWindowMs ?? AUTOMATIC_CANCEL_WINDOW_MS;
    const due = ids.map((id) => this.#ledger.require(id)).filter((r) => r.state === "auto_authorised" && !r.heldForUser);
    if (ms <= 0 || !due.length) return;
    const payAt = this.#now() + ms;
    for (const record of due) {
      this.#waiting.add(record.id);
      record.payAt = payAt;
      this.#ledger.publish(record);
    }
    try {
      await this.#sleep(ms);
    } finally {
      for (const record of due) {
        this.#waiting.delete(record.id);
        const now = this.#ledger.require(record.id);
        if (now.payAt !== undefined) {
          delete now.payAt;
          this.#ledger.publish(now);
        }
      }
    }
  }

  /**
   * The user's explicit yes, after automatic payments could not be paid together: pays each of
   * them ON ITS OWN, each checked again by every rule and by the permission's contracts, so what
   * fits is paid and the rest becomes a normal card. Only payments held for this answer are paid.
   * Trusted UI only (never on the agent port); the page calls it only from the user's click.
   */
  async payAutomaticOneByOne(ids: readonly string[]): Promise<TransferReview[]> {
    const unique = [...new Set(ids)];
    if (unique.some((id) => this.#inFlight.has(id))) throw new AccessLayerError("DUPLICATE_EXECUTION", "These are already being paid. Wait for them to finish.");
    for (const id of unique) this.#inFlight.add(id);
    try {
      const reviews: TransferReview[] = [];
      for (const id of unique) {
        const record = this.#ledger.require(id);
        if (!record.heldForUser || record.state !== "auto_authorised") {
          reviews.push(this.#reviews.toReview(record));
          continue;
        }
        delete record.heldForUser;
        this.#ledger.save(record);
        this.#ledger.emit("approval.granted", record, "user_allowed_one_by_one");
        try {
          const prepared = await this.#prepareAutomatic(record, { userAllowedAlone: true });
          reviews.push("grant" in prepared ? await this.#payPrepared(prepared) : prepared);
        } catch {
          reviews.push(this.#reviews.toReview(this.#ledger.require(id)));
        }
      }
      return reviews;
    } finally {
      for (const id of unique) this.#inFlight.delete(id);
    }
  }

  /** The user's no: held automatic payments become normal cards to approve (or cancel) one by one. */
  declineAutomaticOneByOne(ids: readonly string[]): TransferReview[] {
    return [...new Set(ids)].map((id) => {
      const record = this.#ledger.require(id);
      if (!record.heldForUser || record.state !== "auto_authorised" || this.#inFlight.has(id)) return this.#reviews.toReview(record);
      delete record.heldForUser;
      return this.#tracking.toManual(record, ["You chose to approve these yourself after they could not be paid together."]);
    });
  }

  async #payPreparedTogether(prepared: readonly PreparedAutomatic[]): Promise<TransferReview[]> {
    const auto = this.#automation!;
    // A payment cancelled or invalidated while the others were being prepared is never paid (#404).
    const changed = prepared.filter(({ record }) => this.#changedSincePrepared(record));
    const changedReviews = changed.map(({ record }) => this.#reviews.toReview(this.#ledger.require(record.id)));
    const ready = prepared.filter((p) => !changed.includes(p));
    if (ready.length === 0) return changedReviews;
    if (ready.length === 1) return [...changedReviews, await this.#payPrepared(ready[0]!)];
    // Paid together or not at all: over a budget together, none of them is paid.
    const overBudget = this.#budget.reserve(
      ready.map(({ record }) => ({ id: record.id, spends: this.#budget.spendsOf(record) })),
      "these",
    );
    if (overBudget !== null) {
      return [...changedReviews, ...ready.map(({ record }) => {
        this.#ledger.fail(record, "invalidated", "REVALIDATION_FAILED", FINAL_CHECK_FAILED, [overBudget]);
        return this.#reviews.toReview(record);
      })];
    }
    for (const { record } of ready) {
      this.#ledger.transition(record, "session_signing", `Paying automatically under the user's permission, together with ${ready.length - 1} other payment(s).`);
      this.#ledger.emit("automation.session_signing", record, "automatic_group");
      this.#ledger.publish(record);
    }
    let outcome: AutomaticPayOutcome;
    try {
      outcome = await auto.executor.payMany!(ready.map((p) => ({ grant: p.grant, payment: p.payment })));
    } catch (err) {
      const info = toErrorInfo(err);
      return [...changedReviews, ...ready.map(({ record }) => {
        this.#ledger.fail(record, "failed", info.code, `Automatic payment failed before it was sent: ${info.message}`);
        this.#ledger.emit("transaction.failed", record, info.code);
        return this.#reviews.toReview(record);
      })];
    }
    if (outcome.status === "refused") {
      // Nothing was sent. Paying them one at a time would pay only some of what the user asked for
      // together, so that needs the user's explicit yes (payAutomaticOneByOne). Until then they wait.
      const reason = `The permission's contracts refused paying these together: ${outcome.reason}`;
      return [...changedReviews, ...ready.map(({ record }) => {
        record.heldForUser = { reason, at: this.#now() };
        this.#ledger.transition(record, "auto_authorised", "Not paid: could not be paid together. Waiting for your answer.");
        this.#ledger.emit("automation.fallback", record, "combined_payment_refused");
        return this.#ledger.publish(record);
      })];
    }
    const reviews: TransferReview[] = [...changedReviews];
    for (const { record } of ready) reviews.push(await this.#settleAutomatic(record, outcome, ready.length - 1));
    return reviews;
  }

  /* ---------------------------------------------------------------- internals */

  /** True when the stored proposal left the state this prepared copy was checked in. */
  #changedSincePrepared(record: ProposalRecord): boolean {
    return this.#ledger.get(record.id)?.state !== record.state;
  }

  /**
   * Whether a transfer may be paid automatically, and why not. Undefined when automatic payments
   * are not set up, turned off, or the transfer already failed its normal checks.
   */
  async automationDecision(
    intent: ProposalIntent,
    ctx: { chat?: string | undefined; recipientSource: RecipientSource; provenance: readonly FieldProvenance[]; confirmations: number; checks: readonly CheckResult[]; account: Address | null },
    excludeId?: string,
  ): Promise<{ decision: NonNullable<ProposalRecord["automation"]>; grant: Grant | null; payment: AutomaticPayment | null } | undefined> {
    const auto = this.#automation;
    if (!auto) return undefined;
    const policy = auto.policy();
    if (!policy.enabled || hasFailure(ctx.checks)) return undefined;
    const payment: AutomaticPayment | null =
      intent.kind === "native_transfer"
        ? { asset: { kind: "native" }, to: intent.recipient as Address, amount: BigInt(intent.amountWei) }
        : intent.kind === "erc20_transfer"
          ? { asset: { kind: "erc20", token: intent.token as Address }, to: intent.recipient as Address, amount: BigInt(intent.amountRaw) }
          : null;
    let grant: Grant | null = null;
    let live = null;
    let fee: bigint | null = null;
    if (payment && ctx.account) {
      try {
        grant = await auto.executor.findGrant(ctx.account, this.#network.chainId, payment.asset, payment.to);
        if (grant) [live, fee] = await Promise.all([auto.executor.liveState(grant), auto.executor.estimatedFee(grant, payment)]);
      } catch {
        // Unreadable permission state fails closed: the checks below report it and the user approves by hand.
      }
    }
    const pending = grant ? this.#pendingAutomatic(grant.delegationHash, excludeId) : 0n;
    const checks = automationChecks({
      policy,
      guard: auto.guard,
      kind: intent.kind === "native_transfer" || intent.kind === "erc20_transfer" ? intent.kind : "other",
      tokenListed: intent.kind === "erc20_transfer" && intent.tokenTrust === "listed" && this.#rules.listedToken(intent.token) !== undefined,
      recipientSource: ctx.recipientSource,
      recipientIsContact: payment !== null && this.#addressBook.contains(payment.to),
      namedContactConflict: ctx.checks.some((x) => x.id === "recipient_named_contact" && x.status !== "pass" && x.status !== "skipped"),
      provenance: ctx.provenance,
      confirmationsNeeded: ctx.confirmations,
      payment: payment ?? { asset: { kind: "native" }, to: ZeroAddress as Address, amount: 0n },
      grant,
      live,
      pendingAmount: pending,
      identicalPaidHere: identicalPaidInChat(this.#ledger.values(), intent, ctx.chat, excludeId) !== undefined,
      estimatedFee: fee,
      nowMs: this.#now(),
    });
    const reasons = automationReasons(checks);
    return {
      decision: {
        mode: reasons.length === 0 ? "automatic" : "manual",
        checks,
        reasons,
        ...(grant ? { delegationHash: grant.delegationHash, periodAmount: grant.periodAmount.toString() } : {}),
        ...(live ? { availableBefore: (live.available - pending).toString() } : {}),
      },
      grant,
      payment,
    };
  }

  /** Amounts of automatic payments under one permission that are decided but not yet on-chain. */
  #pendingAutomatic(delegationHash: Hex, excludeId?: string): bigint {
    let sum = 0n;
    for (const r of this.#ledger.values()) {
      if (r.id === excludeId || r.automation?.delegationHash !== delegationHash) continue;
      if (r.state !== "auto_authorised" && r.state !== "session_signing") continue;
      if (r.intent.kind === "native_transfer") sum += BigInt(r.intent.amountWei);
      else if (r.intent.kind === "erc20_transfer") sum += BigInt(r.intent.amountRaw);
    }
    return sum;
  }
}
