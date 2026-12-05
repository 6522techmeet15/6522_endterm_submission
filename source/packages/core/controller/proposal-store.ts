import type { Address, Hex, UnsignedTransaction } from "../wallet/types.js";
import type { ErrorInfo } from "../../shared/errors/errors.js";
import type { Erc20ApproveIntent } from "../intent/approve.js";
import type { FieldConfirmation, FieldProvenance, IntentField } from "../intent/layer.js";
import type { SwapIntent } from "../intent/swap.js";
import type { Erc20RevokeIntent, TransferIntent } from "../intent/transfer.js";
import type { CheckResult } from "../validation/checks.js";

/**
 * Lifecycle (PROPOSED and VALIDATED are transient inside `proposeTransfer`):
 *
 *   awaiting_user_approval → approved → wallet_requested → submitted → confirmed | reverted
 *   rejected_by_checks (terminal)          ↘ rejected_by_user | failed
 *   awaiting_user_approval | approved → cancelled | invalidated | expired (terminal)
 *
 * Automatic (pre-authorised) payments, only when a permission from the user's wallet covers it:
 *
 *   auto_authorised → session_signing → confirmed | reverted | failed
 *   auto_authorised | session_signing → awaiting_user_approval (any automatic-mode check fails: the
 *   user approves it by hand instead); auto_authorised → cancelled | invalidated | expired
 *
 * Batches (several payments in one wallet confirmation, EIP-5792): members move together through
 * approved → wallet_requested → submitted → confirmed | reverted. A batch that ends before anything
 * was sent (cancelled, the wallet cannot batch, one member fails its last check) returns the
 * other members from approved to awaiting_user_approval, so each can still be sent from its card.
 */
export type ProposalState =
  | "rejected_by_checks"
  | "awaiting_user_approval"
  | "auto_authorised"
  | "session_signing"
  | "approved"
  | "wallet_requested"
  | "submitted"
  | "confirmed"
  | "reverted"
  | "rejected_by_user"
  | "cancelled"
  | "failed"
  | "invalidated"
  | "expired";

export const ACTIVE_STATES: readonly ProposalState[] = ["awaiting_user_approval", "approved", "auto_authorised"];

/**
 * What was known about the token when an ERC-20 transfer was proposed. Used for display of an
 * unlisted token only: a listed token's label, name and decimals are read from the trusted list
 * every time, so changing this in storage cannot make an unlisted token look trusted.
 */
export interface ProposalTokenSnapshot {
  readonly address: Address;
  readonly listed: boolean;
  readonly symbol: string | null;
  readonly name: string | null;
  readonly decimals: number;
  readonly untrustedSymbol?: string;
  readonly untrustedName?: string;
}

/**
 * A dollar amount paid in ETH ("pay $10 to Rahul"): the dollars and the ETH/USD price the ETH amount
 * was worked out from. Read by trusted code from the app's own price feed, never from the model. Bound
 * by the approval digest, so a different price is a different approval.
 */
export interface ProposalConversion {
  /** The dollar amount, in whole cents. */
  readonly usdCents: string;
  /** The feed's answer: dollars per ETH scaled by 10^decimals. */
  readonly answer: string;
  readonly decimals: number;
  readonly roundId: string;
  /** When the feed last updated, in Unix seconds. */
  readonly updatedAt: number;
  readonly feed: Address;
  /** Where the price came from, for the card. */
  readonly label: string;
}

/**
 * A recipient given as an ENS name (#180): the name and where its address was read. Read by trusted code
 * from the network's own ENS registry, never from the model. The name is looked up again right before
 * sending; if it no longer points to the transfer's recipient, nothing is sent.
 */
export interface ProposalEns {
  /** Normalised (ENSIP-15). */
  readonly name: string;
  /** The address the name pointed to when the proposal was made: always the transfer's recipient. */
  readonly address: Address;
  readonly registry: Address;
  readonly resolver: Address;
  /** The network it was looked up on, for the card. */
  readonly network: string;
}

/** Everything a proposal can describe: a transfer, a Uniswap swap, or the approval a token swap needs. */
export type ProposalIntent = TransferIntent | SwapIntent | Erc20ApproveIntent | Erc20RevokeIntent;

/**
 * Where the recipient came from. A swap's output always goes to the sender: `own_account`. An
 * approval's spender is the Uniswap router from the app's own config: `app_contract`. A transfer to an
 * ENS name: `ens`, with the name in `recipientName` and `ens`.
 */
export type RecipientSource = "address_book" | "literal_address" | "ens" | "own_account" | "app_contract";

export interface ProposalRecord {
  readonly id: string;
  state: ProposalState;
  readonly createdAt: number;
  /** Only ProposalLedger.release changes it: a payment of a batch gets its full time once the whole batch is made. */
  expiresAt: number;
  readonly intent: ProposalIntent;
  /** For a revoke, "recipient" means the spender whose allowance is removed. */
  readonly recipientSource: RecipientSource;
  readonly recipientName?: string;
  /** Where each value came from, and the ticks the user must give (intent layer). */
  readonly provenance: readonly FieldProvenance[];
  readonly confirmations: readonly FieldConfirmation[];
  /** intent-v13: the user's message the judge cited as the request (their own words, shown on the card). */
  readonly asked?: string;
  /** intent-v13: the pasted text that was the whole request (shown on the card as pasted, never as the user's words). */
  readonly pastedRequest?: string;
  readonly intentLayerVersion: string;
  /** The request this proposal stands for, as the intent layer tracks it. */
  readonly claim?: string;
  /** The chat it was proposed in (AccessControllerOptions.currentChat): a repeat is warned about only within it. */
  readonly chat?: string;
  /**
   * The turn of the user's latest message when it was proposed (IntentLayer.latestUserTurn). Once it may have paid,
   * only a message sent after this turn can ask for exactly this payment again (GroundContext.paidIn, #493).
   */
  readonly turn?: string;
  readonly transaction: UnsignedTransaction;
  readonly digest: string;
  readonly estimatedFeeWei: bigint | null;
  readonly checks: readonly CheckResult[];
  /** Wallet context observed when the proposal was validated. */
  readonly validatedAccount: Address | null;
  readonly validatedChainId: number | null;
  /** ERC-20 transfers only. */
  readonly token?: ProposalTokenSnapshot;
  /** ETH transfers of a dollar amount only: the dollars and the price behind `amountWei`. */
  readonly conversion?: ProposalConversion;
  /** Transfers to an ENS name only: the name, checked again right before sending. */
  readonly ens?: ProposalEns;
  /** The user's acknowledgement that the token is not on the trusted list, bound to the digest. */
  untrustedTokenAck?: { readonly digest: string; readonly at: number };
  /**
   * Set while this payment is approved as part of an EIP-5792 batch: it is then sent only with that
   * batch (`executeBatch`), never on its own. Cleared when the batch is cancelled before sending.
   */
  batchId?: string;
  /**
   * A token swap and the exact router approval it needs, proposed as a pair to go in one
   * all-or-nothing group: the approval names its swap and the swap names its approval. While paired,
   * the approval is never sent on its own (that is how an approval used to land without its swap).
   * Unpaired only when the wallet cannot send them together.
   */
  pairedSwapId?: string;
  pairedApprovalId?: string;
  approval?: {
    readonly digest: string;
    readonly approvedAt: number;
    readonly account: Address;
    readonly chainId: number;
    readonly confirmedFields: readonly IntentField[];
  };
  /** Result of looking for the token's Transfer event after a successful receipt. */
  tokenTransferEvent?: "verified" | "mismatch" | "unavailable";
  /**
   * Swaps only: after a successful receipt, whether tokenOut's Transfer events show the sender
   * received at least the minimum, and how much (smallest unit) they show.
   */
  swapOutput?: { readonly event: "verified" | "mismatch" | "unavailable"; readonly receivedRaw?: string };
  /**
   * Automatic mode. `automatic`: a permission from the user's wallet covers it and every
   * automatic-mode check passed, so the app pays it without a click (never the agent). `manual`:
   * at least one check failed; `reasons` say why and the user approves it as usual.
   */
  automation?: {
    mode: "automatic" | "manual";
    readonly checks: readonly CheckResult[];
    readonly reasons: readonly string[];
    readonly delegationHash?: Hex;
    /** The permission's limit per period and what was left before this payment (smallest unit). */
    readonly periodAmount?: string;
    readonly availableBefore?: string;
  };
  /**
   * Automatic payments that could not be paid together (the permission's contracts refused the
   * combined payment). They are held, unpaid, until the user answers: only `payAutomaticOneByOne`
   * (trusted UI, after the user's explicit yes) pays them, each on its own; `declineAutomaticOneByOne`
   * turns them into normal cards. No automatic path pays a held payment by itself.
   */
  heldForUser?: { readonly reason: string; readonly at: number };
  /**
   * Automatic payments only: set while the payment waits out its cancel window (automatic.ts), to when it will be
   * signed unless the user presses "Don't send". Cleared when the wait ends.
   */
  payAt?: number;
  /** Revokes only: the allowance read when the revoke was proposed (display only; re-read before execution). */
  readonly allowanceRawAtProposal?: bigint;
  /** Revokes only: the spender's account type, for display. */
  readonly spenderType?: string;
  /** Revokes only: whether `allowance()` read 0 after a successful receipt. */
  revokeResult?: "verified" | "mismatch" | "unavailable";
  txHash?: Hex;
  receipt?: { readonly status: "success" | "reverted"; readonly blockNumber: bigint; readonly gasUsed: bigint };
  error?: ErrorInfo;
  warnings: string[];
  history: { readonly state: ProposalState; readonly at: number; readonly reason?: string }[];
}

/**
 * Proposal persistence. The controller re-verifies the digest of whatever it reads back, so a
 * store that is tampered with (for example browser storage) cannot change what gets executed.
 */
export interface ProposalStore {
  get(id: string): ProposalRecord | undefined;
  set(record: ProposalRecord): void;
  values(): ProposalRecord[];
}

/** In-memory store that copies on read and write so callers never share mutable references. */
export class MemoryProposalStore implements ProposalStore {
  readonly #records = new Map<string, ProposalRecord>();

  get(id: string): ProposalRecord | undefined {
    const r = this.#records.get(id);
    return r ? structuredClone(r) : undefined;
  }

  set(record: ProposalRecord): void {
    this.#records.set(record.id, structuredClone(record));
  }

  values(): ProposalRecord[] {
    return [...this.#records.values()].map((r) => structuredClone(r));
  }
}
