import type { BatchReview, TransferReview } from "../../../packages/core/controller/access-controller.js";
import type { IntentField } from "../../../packages/core/intent/layer.js";
import type { PanelVerdict } from "@/features/documents/lib/documents";

// Anvil's public dev accounts, as saved contacts.
export const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

/** A clean 0.05 ETH transfer to the contact Rahul, waiting for approval. */
export const noTicks = new Set<IntentField>();
export const pass = (id: string, message: string) => ({ id, status: "pass", message }) as TransferReview["checks"][number];

export function transferReview(over: Partial<TransferReview> = {}): TransferReview {
  return {
    proposalId: "p1",
    state: "awaiting_user_approval",
    kind: "native_transfer",
    createdAt: "2026-11-11T10:00:00.000Z",
    expiresAt: "2026-11-11T10:10:00.000Z",
    sender: "0x0000000000000000000000000000000000000a11",
    recipient: RAHUL,
    recipientName: "Rahul",
    recipientSource: "address_book",
    provenance: [
      { field: "recipient", decision: "ok", label: "", sources: [{ kind: "contact", name: "Rahul", turnId: "t1" }] },
      { field: "amount", decision: "ok", label: "", sources: [{ kind: "user", turnId: "t1", quote: "send 0.05 ETH to Rahul" }] },
    ],
    requiredConfirmations: [],
    intentLayerVersion: "intent-v9",
    amountWei: "50000000000000000",
    amountEth: "0.05",
    chainId: 31337,
    networkName: "Anvil Local",
    checks: [
      { id: "recipient_source", status: "pass", message: "Recipient: Your contact Rahul" },
      pass("recipient_valid", "Recipient is a valid address."),
      pass("sufficient_balance", "Balance covers amount plus estimated fee."),
    ],
    needsTokenAcknowledgement: false,
    canProceed: true,
    digest: "sha256:abc",
    warnings: [],
    history: [],
    ...over,
  } as TransferReview;
}

/** Sample payments and a two-payment group (Rahul and Priya). */
export const noTicksFor = () => new Set<IntentField>();

export function payment(id: string, over: Partial<TransferReview> = {}): TransferReview {
  return {
    proposalId: id,
    state: "awaiting_user_approval",
    kind: "native_transfer",
    recipient: RAHUL,
    recipientName: "Rahul",
    amountEth: "0.1",
    amountWei: "100000000000000000",
    requiredConfirmations: [],
    provenance: [],
    canProceed: true,
    checks: [],
    warnings: [],
    history: [],
    digest: `sha256:${id}`,
    ...over,
  } as unknown as TransferReview;
}

export function group(over: Partial<BatchReview> = {}): BatchReview {
  return {
    batchId: "g1",
    createdBy: "user",
    state: "awaiting_user_approval",
    memberIds: ["a", "b"],
    members: [payment("a"), payment("b", { recipient: PRIYA, recipientName: "Priya <b>", amountEth: "0.2" })],
    totals: [{ asset: "ETH", amount: "0.3" }],
    estimatedFeeEth: "0.0001",
    upgradeRequired: false,
    checks: [{ id: "batch_eth_total", status: "pass", message: "ok" }],
    canProceed: true,
    digest: "sha256:group",
    warnings: [],
    ...over,
  };
}

/** A 0.01 ETH transfer to Rahul as the activity log records it. */
export const TX = `0x${"ab".repeat(32)}` as `0x${string}`;

export function activityReview(over: Partial<TransferReview> = {}): TransferReview {
  return {
    proposalId: "6f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e6f",
    state: "awaiting_user_approval",
    kind: "native_transfer",
    createdAt: "2026-11-17T10:00:00.000Z",
    recipient: RAHUL,
    recipientName: "Rahul",
    amountWei: "10000000000000000",
    amountEth: "0.01",
    chainId: 31337,
    checks: [],
    ...over,
  } as TransferReview;
}

/** A clean PDF verdict (PASS, nothing removed). */
export const cleanVerdict: PanelVerdict = {
  documentId: "a".repeat(32), verdict: "PASS", isolation: "container", findings: [], removed: { hiddenItems: 0 },
  reputation: null, label: "clean.pdf", kind: "file",
};
