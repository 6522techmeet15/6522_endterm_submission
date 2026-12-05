import { decodeDelegations, encodeDelegations, hashDelegation, SIGNABLE_DELEGATION_TYPED_DATA, toDelegationStruct } from "@metamask/smart-accounts-kit/utils";
import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { disableDelegationCalldata, openClaimContext, ticketContext } from "../../../../packages/adapters/wallets/session/delegation-redeemer.js";
import { ANY_DELEGATE } from "../../../../packages/core/automations/claim-link.js";
import { ticketCaveats } from "../../../../packages/core/automations/tickets.js";
import type { Address, Hex } from "../../../../packages/core/wallet/types.js";
import { TEST_FRAMEWORK } from "../../../core/automations/permission-requests.test-helpers.js";

const USER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const RIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const DM = TEST_FRAMEWORK.delegationManager as Address;
const CHAIN = 11_155_111;

/** A spend limit the user granted to `delegate` (unsigned: only its shape matters here). */
function grantContext(delegate: Address): Hex {
  return encodeDelegations([
    {
      delegate,
      delegator: USER,
      authority: `0x${"f".repeat(64)}`,
      caveats: [{ enforcer: TEST_FRAMEWORK.enforcers.NativeTokenPeriodTransferEnforcer as Address, terms: "0x01", args: "0x" }],
      salt: "0x01",
      signature: "0x",
    },
  ]) as Hex;
}

describe("ticketContext", () => {
  it("puts one delegation from the app's key to anyone in front of the spend limit, with the ticket's rules, signed by that key", async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    const parent = grantContext(key.address);
    const caveats = ticketCaveats(TEST_FRAMEWORK, { payee: RIYA, amount: 10n ** 14n, startTime: 1_795_945_440, expiry: 1_796_031_540 });
    const t = await ticketContext(key, parent, caveats, DM, CHAIN);

    const chain = decodeDelegations(t.context);
    expect(chain).toHaveLength(2);
    const [leaf, root] = chain as [(typeof chain)[0], (typeof chain)[0]];
    expect(root).toEqual(decodeDelegations(parent)[0]);
    expect(leaf.delegate.toLowerCase()).toBe(ANY_DELEGATE.toLowerCase());
    expect(leaf.delegator.toLowerCase()).toBe(key.address.toLowerCase());
    expect(leaf.authority).toBe(hashDelegation(root));
    expect(leaf.caveats.map((c) => [c.enforcer.toLowerCase(), c.terms])).toEqual(caveats.map((c) => [c.enforcer.toLowerCase(), c.terms]));
    expect(t.hash).toBe(hashDelegation(leaf));
    expect(t.delegation.salt).toBe(BigInt(leaf.salt));
    const valid = await verifyTypedData({
      address: key.address,
      domain: { chainId: CHAIN, name: "DelegationManager", version: "1", verifyingContract: DM },
      types: SIGNABLE_DELEGATION_TYPED_DATA,
      primaryType: "Delegation",
      message: toDelegationStruct(leaf),
      signature: leaf.signature,
    });
    expect(valid).toBe(true);
    // The key alone can turn it off again: disableDelegation takes the leaf as returned.
    expect(disableDelegationCalldata(t.delegation).startsWith("0x")).toBe(true);
  });

  it("refuses a spend limit granted to another key, and a fresh salt makes every ticket distinct", async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    await expect(ticketContext(key, grantContext(RIYA), [], DM, CHAIN)).rejects.toThrow("not for this key");
    const a = await ticketContext(key, grantContext(key.address), [], DM, CHAIN);
    const b = await ticketContext(key, grantContext(key.address), [], DM, CHAIN);
    expect(a.hash).not.toBe(b.hash);
  });

  it("an open claim step is a ticket with no rules", async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    const leaf = decodeDelegations(await openClaimContext(key, grantContext(key.address), DM, CHAIN))[0]!;
    expect(leaf.caveats).toEqual([]);
    expect(leaf.delegate.toLowerCase()).toBe(ANY_DELEGATE.toLowerCase());
  });
});
