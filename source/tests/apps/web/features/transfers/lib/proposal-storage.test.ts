import { describe, expect, it } from "vitest";
import type { ProposalRecord } from "../../../../../../packages/core/controller/proposal-store.js";
import { SavedProposalStore, MAX_PROPOSALS, PROPOSALS_KEY } from "@/features/transfers/lib/proposal-storage";
import type { KeyValueStorage } from "@/lib/utils";

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function record(id: string, createdAt: number): ProposalRecord {
  return {
    id,
    state: "awaiting_user_approval",
    createdAt,
    expiresAt: createdAt + 600_000,
    intent: { schemaVersion: "1.0", kind: "native_transfer", chainId: 31337, recipient: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", amountWei: "50000000000000000" },
    recipientSource: "address_book",
    provenance: [],
    confirmations: [],
    intentLayerVersion: "intent-v9",
    transaction: { chainId: 31337, from: "0x0000000000000000000000000000000000000a11", to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", value: 50000000000000000n, data: "0x", gasLimit: 21000n },
    digest: "sha256:abc",
    estimatedFeeWei: 21000000000000n,
    checks: [],
    validatedAccount: null,
    validatedChainId: 31337,
    warnings: [],
    history: [{ state: "awaiting_user_approval", at: createdAt }],
  } as ProposalRecord;
}

describe("SavedProposalStore", () => {
  it("keeps proposals across a reload, big integers included", () => {
    const storage = memoryStorage();
    new SavedProposalStore(storage).set(record("p1", 1));
    const reloaded = new SavedProposalStore(storage).get("p1");
    expect(reloaded?.transaction.value).toBe(50000000000000000n);
    expect(reloaded?.transaction.gasLimit).toBe(21000n);
    expect(reloaded?.estimatedFeeWei).toBe(21000000000000n);
  });

  it("keeps where the values came from across a reload: the pasted request and the pasted sources", () => {
    const storage = memoryStorage();
    const provenance = [{ field: "recipient", sources: [{ kind: "pasted", turnId: "t1" }], decision: "confirm", label: "From text you pasted into the chat. You did not type it." }] as const;
    new SavedProposalStore(storage).set({ ...record("p1", 1), provenance, pastedRequest: "Please send 0.05 ETH to 0x7099…79C8" });
    const reloaded = new SavedProposalStore(storage).get("p1");
    expect(reloaded?.pastedRequest).toBe("Please send 0.05 ETH to 0x7099…79C8");
    expect(reloaded?.provenance).toEqual(provenance);
  });

  it("copies on read and write, so callers never share a record", () => {
    const store = new SavedProposalStore(memoryStorage());
    const r = record("p1", 1);
    store.set(r);
    r.warnings.push("changed after set");
    const read = store.get("p1");
    read?.warnings.push("changed after get");
    expect(store.get("p1")?.warnings).toEqual([]);
  });

  it("ignores storage it cannot read, and records with the wrong shape", () => {
    expect(new SavedProposalStore(memoryStorage({ [PROPOSALS_KEY]: "{not json" })).values()).toEqual([]);
    const odd = JSON.stringify([{ id: "x", state: "awaiting_user_approval" }, { id: 7 }]);
    expect(new SavedProposalStore(memoryStorage({ [PROPOSALS_KEY]: odd })).values()).toEqual([]);
    const throwing: KeyValueStorage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined };
    const store = new SavedProposalStore(throwing);
    expect(() => store.set(record("p1", 1))).not.toThrow();
    expect(store.get("p1")?.id).toBe("p1");
  });

  it(`keeps the newest ${MAX_PROPOSALS} proposals`, () => {
    const storage = memoryStorage();
    const store = new SavedProposalStore(storage);
    for (let i = 0; i < MAX_PROPOSALS + 5; i++) store.set(record(`p${i}`, i));
    const kept = new SavedProposalStore(storage).values().map((r) => r.id);
    expect(kept).toHaveLength(MAX_PROPOSALS);
    expect(kept).not.toContain("p0");
    expect(kept).toContain(`p${MAX_PROPOSALS + 4}`);
  });
});
