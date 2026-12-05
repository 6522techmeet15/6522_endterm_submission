import type { Address, UnsignedTransaction } from "../wallet/types.js";
import { approvalDigest } from "../authorization/approval.js";
import type { AddressBook } from "../permissions/address-book.js";
import type { ListedToken, TokenRegistry } from "../permissions/token-registry.js";
import {
  buildErc20Approve,
  buildErc20Revoke,
  buildSwap,
  buildTransfer,
} from "../transaction/transaction.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";
import type { ProposalRecord } from "./proposal-store.js";
import type { ProposalLedger } from "./ledger.js";
import { sameAddress } from "../wallet/address.js";

export interface ProposalRulesOptions {
  readonly tokens: TokenRegistry;
  readonly uniswap: UniswapConfig | undefined;
  readonly addressBook: AddressBook;
  readonly ledger: ProposalLedger;
}

/**
 * Rules about one stored proposal that the review, approval and sending all apply (#102): whether
 * its transaction is still exactly what was built, whether its token needs the user's acknowledgement,
 * and whether a payment is the first to its address. Read-only: never writes a record.
 */
export class ProposalRules {
  readonly #tokens: TokenRegistry;
  readonly #uniswap: UniswapConfig | undefined;
  readonly #addressBook: AddressBook;
  readonly #ledger: ProposalLedger;

  constructor(options: ProposalRulesOptions) {
    this.#tokens = options.tokens;
    this.#uniswap = options.uniswap;
    this.#addressBook = options.addressBook;
    this.#ledger = options.ledger;
  }

  /** The token's entry in the trusted list right now, or undefined when it is not listed. */
  listedToken(address: string): ListedToken | undefined {
    const resolved = this.#tokens.resolve(address);
    return resolved.status === "listed" ? resolved.token : undefined;
  }

  /**
   * True for an ERC-20 transfer whose token is not on the trusted list. The list is asked every
   * time; the stored `tokenTrust` can only add the requirement, never remove it.
   */
  isUntrustedTokenTransfer(record: ProposalRecord): boolean {
    const intent = record.intent;
    return (
      (intent.kind === "erc20_transfer" || intent.kind === "erc20_revoke") &&
      (intent.tokenTrust !== "listed" || this.#tokens.resolve(intent.token).status !== "listed")
    );
  }

  needsTokenAcknowledgement(record: ProposalRecord): boolean {
    return this.isUntrustedTokenTransfer(record) && record.untrustedTokenAck?.digest !== record.digest;
  }

  /** The stored transaction is exactly what its digest and its intent describe. */
  transactionIntact(record: ProposalRecord): boolean {
    const tx = record.transaction;
    if (approvalDigest(tx, record.conversion) !== record.digest) return false;
    // A dollar conversion belongs to a plain ETH transfer, or a swap paying exactly that much ETH.
    if (record.conversion && !paysConvertedEth(record.intent)) return false;
    let rebuilt: UnsignedTransaction;
    try {
      const intent = record.intent;
      if (intent.kind === "uniswap_swap") {
        // Rebuilt with the app's router and WETH: a stored transaction to any other contract fails.
        if (!this.#uniswap) return false;
        rebuilt = buildSwap(intent, tx.from, this.#uniswap);
      } else if (intent.kind === "erc20_approve") {
        // Rebuilt with the app's router as spender: a stored approval for anyone else fails.
        if (!this.#uniswap) return false;
        rebuilt = buildErc20Approve(intent, tx.from, this.#uniswap);
      } else if (intent.kind === "erc20_revoke") {
        // Always approve(spender, 0): a stored revoke whose amount was changed fails.
        rebuilt = buildErc20Revoke(intent, tx.from);
      } else {
        rebuilt = buildTransfer(intent, tx.from);
      }
    } catch {
      return false;
    }
    return sameAddress(rebuilt.to, tx.to) && rebuilt.value === tx.value && rebuilt.chainId === tx.chainId && rebuilt.data.toLowerCase() === tx.data.toLowerCase();
  }

  /**
   * True for a transfer to an address that is not in the address book and was not paid (confirmed)
   * in this app session, so the card warns the user to compare it. Worked out every time it is asked,
   * so no stored field can hide the warning.
   */
  isFirstPayment(record: ProposalRecord): boolean {
    const intent = record.intent;
    if (intent.kind !== "native_transfer" && intent.kind !== "erc20_transfer") return false;
    if (record.recipientSource === "address_book" || this.#addressBook.contains(intent.recipient as Address)) return false;
    return !this.#ledger.confirmedTransfersTo(intent.recipient).some((id) => id !== record.id);
  }
}

/** What a dollar amount may pay: a plain ETH transfer, or the exact ETH a swap pays. */
function paysConvertedEth(intent: ProposalRecord["intent"]): boolean {
  return intent.kind === "native_transfer" || (intent.kind === "uniswap_swap" && intent.tokenIn === "ETH" && intent.mode === "exact_input");
}
