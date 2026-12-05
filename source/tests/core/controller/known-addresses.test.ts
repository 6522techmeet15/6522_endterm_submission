/** known-addresses.ts: which addresses count as the user's payees for the address-poisoning check (AU-005). */
import { describe, expect, it } from "vitest";
import { getAddress } from "ethers";
import { KnownAddresses } from "../../../packages/core/controller/known-addresses.js";
import type { ProposalLedger } from "../../../packages/core/controller/ledger.js";
import type { ProposalRecord } from "../../../packages/core/controller/proposal-store.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";

const RAHUL = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
const REAL = getAddress("0x8a3f5c00000000000000000000000000000071b2");
const POISON = getAddress("0x8a3f5cdeadbeefdeadbeefdeadbeefdead0071b2");
const OWN = getAddress("0x0000000000000000000000000000000000000a11");
const LISTED = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const UNLISTED = "0x00000000000000000000000000000000000fa4e0";

function known(records: readonly Partial<ProposalRecord>[] = []) {
  const ledger = { values: () => records as ProposalRecord[] } as unknown as ProposalLedger;
  return new KnownAddresses({ addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]), ledger, listed: (t) => t.toLowerCase() === LISTED });
}
const out = (over: Record<string, unknown>) => ({ kind: "eth", direction: "out", counterparty: REAL, asset: "ETH", amount: "0.01", status: "success", ...over });
const flagged = (k: KnownAddresses, recipient = POISON, account?: string) => k.lookalikeContext(recipient, account).lookalikeKnown;

describe("KnownAddresses", () => {
  it("ETH the user sent makes its recipient known: a look-alike of it is flagged as 'paid'", () => {
    const k = known();
    k.notePaid({ transfers: [out({})] });
    expect(flagged(k)).toEqual([{ address: REAL, why: "paid" }]);
  });

  it("a listed token with an amount counts too", () => {
    const k = known();
    k.notePaid({ transfers: [out({ kind: "token", token: LISTED, asset: "USDC", amount: "5" })] });
    expect(flagged(k)).toHaveLength(1);
  });

  it("transfers the user did not necessarily sign do not count: zero amount, unlisted token, incoming, failed", () => {
    const k = known();
    k.notePaid({ transfers: [
      out({ kind: "token", token: LISTED, amount: "0" }),
      out({ kind: "token", token: UNLISTED, amount: "5" }),
      out({ direction: "in" }),
      out({ status: "failed" }),
      out({ counterparty: "not an address" }),
    ] });
    expect(flagged(k)).toEqual([]);
  });

  it("a payment the app saw confirmed counts; one still waiting does not", () => {
    const transfer = (state: ProposalRecord["state"]) => ({ state, intent: { kind: "native_transfer", recipient: REAL } as ProposalRecord["intent"] });
    expect(flagged(known([transfer("confirmed")]))).toHaveLength(1);
    expect(flagged(known([transfer("awaiting_user_approval")]))).toEqual([]);
  });

  it("the user's own account counts as 'own'", () => {
    const lookalike = getAddress(`${OWN.slice(0, 6)}${"de".repeat(16)}${OWN.slice(-4)}`);
    expect(flagged(known(), lookalike, OWN)).toEqual([{ address: OWN, why: "own" }]);
  });

  it("exactly a known address, or a contact, is not a look-alike of another", () => {
    const k = known();
    k.notePaid({ transfers: [out({}), out({ counterparty: POISON })] });
    expect(flagged(k, POISON)).toEqual([]);
    expect(k.lookalikeContext(RAHUL).lookalikeKnown).toEqual([]);
  });

  it("control: an unrelated address is not flagged", () => {
    const k = known();
    k.notePaid({ transfers: [out({})] });
    expect(flagged(k, getAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"))).toEqual([]);
  });
});
