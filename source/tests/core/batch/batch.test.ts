import { describe, expect, it } from "vitest";
import type { Address, BatchCall, Hex, ObservedTransaction } from "../../../packages/core/wallet/types.js";
import { BATCH_DEFAULT_MODE, BATCH_EXECUTE_SELECTOR, batchDigest, batchMismatches, decodeBatchExecute, encodeBatchExecute } from "../../../packages/core/batch/batch.js";

const FROM = "0x0000000000000000000000000000000000000A11" as Address;
const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const DELEGATOR = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B" as Address;
const CALLS: BatchCall[] = [
  { to: A, value: 10n ** 14n, data: "0x" },
  { to: B, value: 0n, data: "0xa9059cbb" as Hex },
];

function observed(data: Hex, extra: Partial<ObservedTransaction> = {}): ObservedTransaction {
  return { hash: `0x${"1".repeat(64)}`, from: FROM, to: FROM, value: 0n, data, chainId: 11155111, gasLimit: 100_000n, ...extra };
}

describe("batch encoding (MetaMask's EIP-7702 batch)", () => {
  it("uses ERC-7821 execute with batch, revert-on-failure mode", () => {
    expect(BATCH_EXECUTE_SELECTOR).toBe("0xe9ae5c53");
    expect(BATCH_DEFAULT_MODE).toBe(`0x01${"0".repeat(62)}`);
    const decoded = decodeBatchExecute(encodeBatchExecute(CALLS));
    expect(decoded?.mode).toBe(BATCH_DEFAULT_MODE);
    expect(decoded?.calls).toEqual(CALLS.map((c) => ({ ...c, to: c.to })));
  });

  it("refuses other call data, other selectors and trailing bytes", () => {
    expect(decodeBatchExecute("0x")).toBeNull();
    expect(decodeBatchExecute("0xa9059cbb" as Hex)).toBeNull();
    expect(decodeBatchExecute(`${encodeBatchExecute(CALLS)}00` as Hex)).toBeNull();
  });
});

describe("batchMismatches: the sent transaction against the approved group", () => {
  const expected = { from: FROM, chainId: 11155111, calls: CALLS, delegator: DELEGATOR };

  it("accepts exactly the approved calls, with or without the pinned upgrade", () => {
    expect(batchMismatches(observed(encodeBatchExecute(CALLS)), expected)).toEqual([]);
    expect(batchMismatches(observed(encodeBatchExecute(CALLS), { type: 4, authorizationList: [DELEGATOR] }), expected)).toEqual([]);
  });

  it("names every difference", () => {
    const changed = [{ ...CALLS[0]!, value: 1n }, { ...CALLS[1]!, to: A }];
    expect(batchMismatches(observed(encodeBatchExecute(changed)), expected)).toEqual(["amount of payment 1", "recipient of payment 2"]);
    expect(batchMismatches(observed(encodeBatchExecute([...CALLS].reverse())), expected)).toContain("recipient of payment 1");
    expect(batchMismatches(observed(encodeBatchExecute([...CALLS, CALLS[0]!])), expected)).toContain("number of payments (3 instead of 2)");
    expect(batchMismatches(observed(encodeBatchExecute(CALLS), { to: A }), expected)).toEqual(["the account it was sent to"]);
    expect(batchMismatches(observed(encodeBatchExecute(CALLS), { value: 1n }), expected)).toEqual(["ETH attached to the transaction itself"]);
    expect(batchMismatches(observed(encodeBatchExecute(CALLS), { authorizationList: [A] }), expected)).toEqual(["the smart account contract it upgrades to"]);
    expect(batchMismatches(observed("0xdeadbeef" as Hex), expected)).toEqual(["the list of payments (it is not a batch ETHPS can read)"]);
  });

  it("flags a non-atomic mode", () => {
    const tryMode = encodeBatchExecute(CALLS).replace(BATCH_DEFAULT_MODE.slice(2), `0101${"0".repeat(60)}`) as Hex;
    expect(batchMismatches(observed(tryMode), expected)).toEqual(["all-or-nothing mode"]);
  });
});

describe("batchDigest", () => {
  const members = CALLS.map((call, i) => ({ digest: `sha256:${i}`, call }));
  it("changes with order, content, sender and chain", () => {
    const base = batchDigest(1, FROM, members);
    expect(batchDigest(1, FROM, [...members].reverse())).not.toBe(base);
    expect(batchDigest(1, FROM, [{ ...members[0]!, call: { ...CALLS[0]!, value: 2n } }, members[1]!])).not.toBe(base);
    expect(batchDigest(1, A, members)).not.toBe(base);
    expect(batchDigest(2, FROM, members)).not.toBe(base);
    expect(batchDigest(1, FROM, members)).toBe(base);
  });
});
