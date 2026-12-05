import { ZeroAddress } from "ethers";
import type { Address, TransactionWallet } from "../wallet/types.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { normalizeRevokeProposal } from "../intent/revoke.js";
import type { Erc20RevokeIntent } from "../intent/transfer.js";
import type { AddressBook } from "../permissions/address-book.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import { AccountReader } from "../reads/account-reader.js";
import { buildErc20Revoke } from "../transaction/transaction.js";
import { runOnlineChecks } from "../validation/checks.js";
import { runRevokeOfflineChecks, runRevokeOnlineChecks } from "../validation/revoke-checks.js";
import type { ProposeOutcome } from "./types.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { TransferChecks, toSnapshot } from "./proposal-checks/transfer-checks.js";
import type { RejectionPause } from "./pause.js";
import { pausedOutcome, type Proposals } from "./proposals.js";

export interface RevokeProposalsOptions {
  readonly addressBook: AddressBook;
  readonly chainReads: ChainReads;
  readonly network: NetworkConfig;
  readonly now: () => number;
  readonly pause: RejectionPause;
  readonly policy: () => SpendingPolicy;
  readonly proposals: Proposals;
  readonly reader: AccountReader;
  readonly transferChecks: TransferChecks;
  readonly wallet: TransactionWallet;
}

/**
 * Proposes taking back a token permission (#102): approve(spender, 0) for a token the user names. It
 * can only remove a permission, never grant one, so the intent layer does not check it; the token
 * and the spender are still resolved and checked like any proposal.
 */
export class RevokeProposals {
  readonly #addressBook: AddressBook;
  readonly #chainReads: ChainReads;
  readonly #network: NetworkConfig;
  readonly #now: () => number;
  readonly #pause: RejectionPause;
  readonly #policy: () => SpendingPolicy;
  readonly #proposals: Proposals;
  readonly #reader: AccountReader;
  readonly #transferChecks: TransferChecks;
  readonly #wallet: TransactionWallet;

  constructor(options: RevokeProposalsOptions) {
    this.#addressBook = options.addressBook;
    this.#chainReads = options.chainReads;
    this.#network = options.network;
    this.#now = options.now;
    this.#pause = options.pause;
    this.#policy = options.policy;
    this.#proposals = options.proposals;
    this.#reader = options.reader;
    this.#transferChecks = options.transferChecks;
    this.#wallet = options.wallet;
  }

  /**
   * Proposes removing an ERC-20 allowance: `approve(spender, 0)`. The call data is built here from
   * the resolved token and spender; arguments cannot carry an amount, so this can never grant or
   * raise an allowance. Like a transfer, it needs the user's approval in the trusted UI.
   */
  async proposeRevoke(args: unknown): Promise<ProposeOutcome> {
    if (this.#pause.paused) return pausedOutcome();
    const normalized = normalizeRevokeProposal(args, this.#addressBook);
    if (normalized.kind === "clarification") return { status: "needs_clarification", missing: normalized.missing, questions: normalized.questions, reasons: [] };
    if (normalized.kind === "invalid") {
      return {
        status: "invalid",
        error: normalized.details.length
          ? { code: "INVALID_ARGUMENTS", message: normalized.message, details: normalized.details }
          : { code: "INVALID_ARGUMENTS", message: normalized.message },
      };
    }
    const resolved = await this.#transferChecks.resolveTransferToken(normalized.token);
    if (resolved.kind === "clarification") return { status: "needs_clarification", missing: resolved.missing, questions: resolved.questions, reasons: resolved.reasons };
    if (resolved.kind === "invalid") return { status: "invalid", error: resolved.error };
    const tokenInfo = resolved.info;

    const intent: Erc20RevokeIntent = {
      schemaVersion: "1.0",
      kind: "erc20_revoke",
      chainId: this.#network.chainId,
      token: tokenInfo.address,
      spender: normalized.spender,
      tokenTrust: tokenInfo.listed ? "listed" : "unlisted",
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
    const account = await this.#wallet.getAccount().catch(() => null);
    const base = buildErc20Revoke(intent, account ?? (ZeroAddress as Address));
    const state = await this.#chainReads.onlineState(base, account);
    const revokeState = await this.#chainReads.revokeOnlineState(intent, account, state.inFlight, { verifyContract: false });
    const checks = [
      ...runRevokeOfflineChecks(intent, this.#policy(), { configuredChainId: this.#network.chainId, token: this.#transferChecks.tokenTrustContext(intent.token) }),
      ...runOnlineChecks(base, state),
      ...runRevokeOnlineChecks(revokeState),
    ];
    let spenderType: string | undefined;
    try {
      spenderType = (await this.#reader.accountCode(intent.spender as Address)).accountType;
    } catch {
      spenderType = undefined;
    }
    return this.#proposals.createProposal(
      {
        kind: "evaluated",
        intent,
        recipientSource: normalized.spenderSource,
        ...(normalized.spenderName !== undefined ? { recipientName: normalized.spenderName } : {}),
        // A revoke is not checked by the intent layer: it can only take a permission away.
        provenance: [],
        confirmations: [],
        transaction: state.gasEstimate !== null ? { ...base, gasLimit: state.gasEstimate } : base,
        token: toSnapshot(tokenInfo),
        checks,
        estimatedFeeWei: state.gasEstimate !== null && state.gasPriceWei !== null ? state.gasEstimate * state.gasPriceWei : null,
        account,
        walletChainId: state.walletChainId,
        revoke: {
          ...(revokeState.allowanceRaw !== null ? { allowanceRaw: revokeState.allowanceRaw } : {}),
          ...(spenderType !== undefined ? { spenderType } : {}),
        },
      },
      this.#now(),
    );
  }
}
