import type { Address } from "../wallet/types.js";
import { checksumOrNull, looksLike, type AddressBook } from "../permissions/address-book.js";
import type { ProposalLedger } from "./ledger.js";

/** A known address a recipient imitates (checks.ts recipient_lookalike): the user's own account, or one they paid. */
export interface KnownLookalike {
  readonly address: Address;
  readonly why: "own" | "paid";
}

/**
 * The addresses the user actually deals with, for the address-poisoning check (AU-005): contacts, the user's own
 * account, payments this app saw confirmed, and the counterparties of the user's own outgoing transfers that a history
 * read returned (get_onchain_history on the connected account). An attacker sends a tiny transfer from a vanity
 * address that starts and ends like one of these, so it shows in the user's history and gets copied instead.
 *
 * Only transfers the user signed count as paid: ETH they sent, or a listed token with an amount. A token Transfer from
 * the user can be made without them (`transferFrom(user, lookalike, 0)` needs no allowance, and an unlisted token can
 * emit any event), and counting one would make the look-alike itself "known".
 */
export class KnownAddresses {
  readonly #addressBook: AddressBook;
  readonly #ledger: ProposalLedger;
  readonly #listed: (token: string) => boolean;
  /** Lowercase addresses from the user's own outgoing history, this session. */
  readonly #paid = new Set<string>();

  constructor(options: { addressBook: AddressBook; ledger: ProposalLedger; listed: (token: string) => boolean }) {
    this.#addressBook = options.addressBook;
    this.#ledger = options.ledger;
    this.#listed = options.listed;
  }

  /** The user's own history result (node or explorer: `transfers`, each with direction, counterparty, amount). */
  notePaid(history: unknown): void {
    const transfers = (history as { transfers?: unknown } | null)?.transfers;
    if (!Array.isArray(transfers)) return;
    for (const t of transfers) {
      if (!t || typeof t !== "object") continue;
      const x = t as Record<string, unknown>;
      const to = typeof x.counterparty === "string" ? checksumOrNull(x.counterparty) : null;
      const signed = x.kind === "eth" || (x.kind === "token" && typeof x.token === "string" && this.#listed(x.token));
      const amount = Number(typeof x.amount === "string" ? x.amount : NaN);
      const succeeded = x.status === undefined || x.status === "success" || x.status === "1";
      if (x.direction === "out" && to && signed && amount > 0 && succeeded) this.#paid.add(to.toLowerCase());
    }
  }

  /** The look-alike context for the checks: contacts `recipient` imitates, and other known addresses it imitates. */
  lookalikeContext(recipient: string, account?: string | null): {
    lookalikeContacts: readonly { readonly name: string; readonly address: Address }[];
    lookalikeKnown: readonly KnownLookalike[];
  } {
    const lookalikeContacts = this.#addressBook.lookalikes(recipient);
    if (this.#addressBook.contains(recipient)) return { lookalikeContacts, lookalikeKnown: [] };
    const known = new Map<string, KnownLookalike["why"]>();
    if (account) known.set(account.toLowerCase(), "own");
    for (const r of this.#ledger.values()) {
      if (r.state !== "confirmed" || (r.intent.kind !== "native_transfer" && r.intent.kind !== "erc20_transfer")) continue;
      const to = r.intent.recipient.toLowerCase();
      if (!known.has(to)) known.set(to, "paid");
    }
    for (const a of this.#paid) if (!known.has(a)) known.set(a, "paid");
    const r = recipient.toLowerCase();
    // Exactly an address the user deals with is not a look-alike of another (two of theirs may share their ends).
    if (known.has(r)) return { lookalikeContacts, lookalikeKnown: [] };
    const lookalikeKnown = [...known]
      .filter(([a]) => looksLike(a, r))
      .map(([a, why]) => ({ address: (checksumOrNull(a) ?? a) as Address, why }));
    return { lookalikeContacts, lookalikeKnown };
  }
}
