import type { ProposalLedger } from "./ledger.js";
import type { ProposalRecord } from "./proposal-store.js";
import type { ProposalPause } from "./types.js";

export interface RejectionPauseOptions {
  readonly ledger: ProposalLedger;
  /** Proposals rejected by checks within `windowMs` that pause new ones; null turns the pause off. */
  readonly rejectionLimit: { readonly max: number; readonly windowMs: number } | null;
  readonly now: () => number;
}

/**
 * The rejection pause (#102): repeated proposals rejected by checks (look-alike addresses, amounts over
 * the limit, ...) are a sign the model is being steered, so after `max` of them within the window new
 * proposals from the agent stop until the user resumes them in the trusted page.
 */
export class RejectionPause {
  readonly #ledger: ProposalLedger;
  readonly #rejectionLimit: { readonly max: number; readonly windowMs: number } | null;
  readonly #now: () => number;
  /** Times (ms) of proposals rejected by checks, newest last, pruned to the window. */
  #rejections: number[] = [];
  /** When proposals were paused (ms), or null. */
  #pausedAt: number | null = null;
  readonly #pauseListeners = new Set<(pause: ProposalPause) => void>();

  constructor(options: RejectionPauseOptions) {
    this.#ledger = options.ledger;
    this.#rejectionLimit = options.rejectionLimit;
    this.#now = options.now;
  }

  /** Whether new proposals from the agent are paused. */
  get paused(): boolean {
    return this.#pausedAt !== null;
  }

  /** Whether the agent's proposals are paused after repeated rejections. Trusted UI only. */
  proposalPause(): ProposalPause {
    const now = this.#now();
    const limit = this.#rejectionLimit;
    return {
      paused: this.#pausedAt !== null,
      ...(this.#pausedAt !== null ? { since: new Date(this.#pausedAt).toISOString() } : {}),
      rejectedInWindow: limit ? this.#rejections.filter((t) => now - t < limit.windowMs).length : this.#rejections.length,
      max: limit?.max ?? null,
      windowMs: limit?.windowMs ?? null,
    };
  }

  /** Called whenever proposals are paused or resumed. Trusted UI only. */
  onProposalPauseChanged(listener: (pause: ProposalPause) => void): () => void {
    this.#pauseListeners.add(listener);
    return () => this.#pauseListeners.delete(listener);
  }

  /**
   * The user lets the assistant propose again and the rejection count starts over. Trusted UI only:
   * it is not on the agent port, so a model cannot lift its own pause.
   */
  resumeProposals(): ProposalPause {
    const wasPaused = this.#pausedAt !== null;
    this.#pausedAt = null;
    this.#rejections = [];
    if (wasPaused) this.#ledger.emitSession("policy.proposals_resumed", "user_resumed");
    return this.#publishPause();
  }

  /** Counts a proposal (or, with null, a MetaMask automation) rejected by checks; true if this one paused proposals. */
  countRejection(record: ProposalRecord | null, now: number): boolean {
    const limit = this.#rejectionLimit;
    if (limit === null) return false;
    this.#rejections = [...this.#rejections.filter((t) => now - t < limit.windowMs), now];
    if (this.#pausedAt !== null || this.#rejections.length < limit.max) return false;
    this.#pausedAt = now;
    if (record) this.#ledger.emit("policy.proposals_paused", record, "too_many_rejected_proposals");
    else this.#ledger.emitSession("policy.proposals_paused", "too_many_rejected_proposals");
    this.#publishPause();
    return true;
  }

  #publishPause(): ProposalPause {
    const pause = this.proposalPause();
    for (const listener of this.#pauseListeners) {
      try {
        listener(pause);
      } catch {
        // A broken listener must not stop the others or the controller.
      }
    }
    return pause;
  }

  /** Stops telling pause listeners (AccessController.dispose). */
  clearPauseListeners(): void {
    this.#pauseListeners.clear();
  }
}
