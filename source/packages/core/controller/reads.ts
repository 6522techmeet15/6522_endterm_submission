import { formatEther } from "ethers";
import type { Address, TransactionWallet } from "../wallet/types.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import type { AddressBook } from "../permissions/address-book.js";
import { AccountReader } from "../reads/account-reader.js";
import { DELEGATION_FRAMEWORK } from "../../shared/config/delegation.js";
import { ProposalLedger } from "./ledger.js";
import { ReviewBuilder } from "./review.js";
import type { TransferReview, WalletInfo, ActivityEntry } from "./types.js";
import { NOT_ADDRESS_OR_CONTACT, NOT_CONNECTED } from "./messages.js";
import { ChainReads } from "./proposal-checks/chain-reads.js";
import { sameAddress } from "../wallet/address.js";

export interface ReadsOptions {
  readonly addressBook: AddressBook;
  readonly chainReads: ChainReads;
  readonly ledger: ProposalLedger;
  readonly network: NetworkConfig;
  readonly reader: AccountReader;
  readonly reviews: ReviewBuilder;
  readonly wallet: TransactionWallet;
}

/**
 * What the page and the agent can read without changing anything (#102): the wallet and network,
 * balances, a proposal's review, the list of reviews and the recent activity the agent may see.
 */
export class Reads {
  readonly #addressBook: AddressBook;
  readonly #chainReads: ChainReads;
  readonly #ledger: ProposalLedger;
  readonly #network: NetworkConfig;
  readonly #reader: AccountReader;
  readonly #reviews: ReviewBuilder;
  readonly #wallet: TransactionWallet;

  constructor(options: ReadsOptions) {
    this.#addressBook = options.addressBook;
    this.#chainReads = options.chainReads;
    this.#ledger = options.ledger;
    this.#network = options.network;
    this.#reader = options.reader;
    this.#reviews = options.reviews;
    this.#wallet = options.wallet;
  }

  /* ---------------------------------------------------------------- read-only */

  async getWalletInfo(): Promise<WalletInfo> {
    const [address, chainId] = await Promise.all([this.#wallet.getAccount(), this.#chainReads.safeChainId()]);
    const onExpectedNetwork = chainId === this.#network.chainId;
    const warnings: string[] = [];
    let code: Awaited<ReturnType<AccountReader["accountCode"]>> | null = null;
    if (address && onExpectedNetwork) {
      try {
        code = await this.#reader.accountCode(address);
      } catch {
        code = null;
      }
    }
    if (address && !onExpectedNetwork) warnings.push(`Wallet is not on ${this.#network.name} (chain ${this.#network.chainId}).`);
    const pinnedDelegator = DELEGATION_FRAMEWORK[this.#network.key]?.statelessDelegator;
    const metamaskSmartAccount =
      code?.accountType === "eip7702_delegated" && code.delegatedTo !== undefined && pinnedDelegator !== undefined && sameAddress(code.delegatedTo, pinnedDelegator);
    if (code?.accountType === "eip7702_delegated" && !metamaskSmartAccount) {
      warnings.push("Your account is a smart account (EIP-7702) with code ETHPS does not know. If you did not set this up, treat the account as compromised.");
    }
    return {
      connected: address !== null,
      address,
      chainId,
      expectedChainId: this.#network.chainId,
      networkName: this.#network.name,
      onExpectedNetwork,
      accountType: code?.accountType ?? null,
      ...(code?.delegatedTo ? { delegatedTo: code.delegatedTo } : {}),
      ...(metamaskSmartAccount ? { metamaskSmartAccount: true } : {}),
      warnings,
    };
  }

  /** Proposals from this app session (newest first, at most 20). No chain indexer is used. */
  getRecentActivity(): { scope: string; proposals: readonly ActivityEntry[] } {
    return {
      scope: "Proposals made in this app session only. Older or external transactions are not included.",
      proposals: this.listReviews()
        .slice(0, 20)
        .map((r) => ({
          proposalId: r.proposalId,
          kind: r.kind,
          state: r.state,
          createdAt: r.createdAt,
          recipient: r.recipient,
          ...(r.recipientName !== undefined ? { recipientName: r.recipientName } : {}),
          ...(r.swap
            ? {
                swap: {
                  mode: r.swap.mode,
                  amountIn: r.swap.mode === "exact_input" ? r.swap.amountIn : r.swap.maxAmountIn,
                  tokenIn: r.swap.tokenIn.symbol,
                  tokenOut: r.swap.tokenOut.symbol,
                  minAmountOut: r.swap.mode === "exact_input" ? r.swap.minAmountOut : r.swap.amountOut,
                },
              }
            : r.approval
              ? { approval: { token: r.approval.token.symbol, amount: r.approval.amount, spender: r.approval.spender } }
              : r.token
              ? { token: { address: r.token.address, symbol: r.token.symbol, trusted: r.token.trusted, amount: r.token.amount } }
              : { amountEth: r.amountEth }),
          ...(r.txHash !== undefined ? { txHash: r.txHash } : {}),
        })),
    };
  }

  async getBalance(address?: string): Promise<{ address: Address; balanceWei: string; balanceEth: string }> {
    let target: Address | null;
    if (address === undefined) target = await this.#wallet.getAccount();
    else {
      const r = this.#addressBook.resolve(address);
      target = r.status === "resolved" ? r.address : null;
      if (!target) throw new AccessLayerError("INVALID_ARGUMENTS", NOT_ADDRESS_OR_CONTACT);
    }
    if (!target) throw new AccessLayerError("WALLET_NOT_CONNECTED", NOT_CONNECTED);
    const balance = await this.#wallet.getBalance(target);
    return { address: target, balanceWei: balance.toString(), balanceEth: formatEther(balance) };
  }

  /* ---------------------------------------------------------------- trusted UI only */

  getReview(id: string): TransferReview {
    return this.#reviews.toReview(this.#ledger.require(id));
  }

  listReviews(): TransferReview[] {
    return this.#ledger.values().sort((a, b) => b.createdAt - a.createdAt).map((r) => this.#reviews.toReview(r));
  }
}
