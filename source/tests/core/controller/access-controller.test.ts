import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import type { AuditEvent } from "../../../packages/core/audit/events.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { AccessController, stateChangedMessage, type TransferReview } from "../../../packages/core/controller/access-controller.js";
import { MemoryProposalStore, type ProposalRecord } from "../../../packages/core/controller/proposal-store.js";
import type { IntentLayer } from "../../../packages/core/intent/layer.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ONE_ETH = 10n ** 18n;

function setup(opts: { balance?: bigint; store?: MemoryProposalStore; now?: () => number; userRequest?: string; intent?: IntentLayer } = {}) {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: opts.balance ?? 10n * ONE_ETH } });
  const wallet = new Eip1193Wallet(provider);
  const audit: AuditEvent[] = [];
  let id = 0;
  const controller = new AccessController({
    // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
    intentLayer: opts.intent ?? createPassthroughIntentLayer(),
    wallet,
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    audit: (e) => audit.push(e),
    newId: () => `id-${++id}`,
    sleep: async () => undefined,
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.userRequest !== undefined ? { currentUserRequest: () => opts.userRequest ?? "" } : {}),
  });
  return { provider, wallet, controller, audit };
}

async function proposeValid(controller: AccessController, args: object = { recipient: "Rahul", amountEth: "0.05" }) {
  const out = await controller.proposeTransfer(args);
  if (out.status !== "awaiting_user_approval") throw new Error(`expected awaiting approval, got ${out.status}`);
  return out.review;
}

describe("AccessController: proposals", () => {
  it("1. accepts a valid ETH transfer and builds an exact review", async () => {
    const { controller } = setup();
    const review = await proposeValid(controller);
    expect(review.state).toBe("awaiting_user_approval");
    expect(review.canProceed).toBe(true);
    expect(review.sender.toLowerCase()).toBe(SENDER);
    expect(review.recipient).toBe(RAHUL);
    expect(review.recipientName).toBe("Rahul");
    expect(review.amountWei).toBe("50000000000000000");
    expect(review.amountEth).toBe("0.05");
    expect(review.chainId).toBe(31337);
    expect(review.estimatedFeeWei).toBe((21_000n * 1_000_000_000n).toString());
    expect(review.checks.every((c) => c.status !== "fail")).toBe(true);
  });

  it("2. rejects an invalid Ethereum address", async () => {
    const { controller } = setup();
    for (const recipient of ["0x1234", "0xZZ97970C51812dc3A010C7d01b50e0d17dc79C8", "0x70997970c51812dc3A010C7d01b50e0d17dc79C8"]) {
      const out = await controller.proposeTransfer({ recipient, amountEth: "0.01" });
      expect(out.status).toBe("invalid");
    }
    const zero = await controller.proposeTransfer({ recipient: "0x0000000000000000000000000000000000000000", amountEth: "0.01" });
    expect(zero.status).toBe("rejected_by_checks");
  });

  it("3. rejects zero and negative amounts", async () => {
    const { controller } = setup();
    const zero = await controller.proposeTransfer({ recipient: "Rahul", amountWei: "0" });
    expect(zero.status).toBe("rejected_by_checks");
    if (zero.status === "rejected_by_checks") {
      expect(zero.review.canProceed).toBe(false);
      expect(zero.review.checks.find((c) => c.id === "amount_positive")?.status).toBe("fail");
    }
    for (const bad of [{ amountWei: "-1" }, { amountEth: "-0.5" }, { amountWei: "1e18" }, { amountEth: "0.1234567890123456789" }]) {
      expect((await controller.proposeTransfer({ recipient: "Rahul", ...bad })).status).toBe("invalid");
    }
  });

  it("5. rejects unsupported actions and unknown fields", async () => {
    const { controller } = setup();
    const out = await controller.proposeTransfer({ action: "swap_tokens", recipient: "Rahul", amountEth: "1" });
    expect(out.status === "invalid" && out.error.code).toBe("UNSUPPORTED_ACTION");
    const extra = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1", data: "0xa9059cbb" });
    expect(extra.status === "invalid" && extra.error.code).toBe("INVALID_ARGUMENTS");
  });

  it("6. rejects a proposal for a different network", async () => {
    const { controller } = setup();
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.01", chainId: 1 });
    expect(out.status).toBe("rejected_by_checks");
    if (out.status === "rejected_by_checks") expect(out.review.checks.find((c) => c.id === "chain_configured")?.status).toBe("fail");
  });

  it("6b. rejects when the wallet itself is on the wrong network", async () => {
    const { controller, provider } = setup();
    provider.chainId = 1;
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.01" });
    expect(out.status).toBe("rejected_by_checks");
    if (out.status === "rejected_by_checks") expect(out.review.checks.find((c) => c.id === "wallet_chain")?.status).toBe("fail");
  });

  it("7. rejects insufficient funds for amount plus gas", async () => {
    const { controller } = setup({ balance: 50_000_000_000_000_000n }); // exactly 0.05 ETH, no room for gas
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    expect(out.status).toBe("rejected_by_checks");
    if (out.status === "rejected_by_checks") expect(out.review.checks.find((c) => c.id === "sufficient_balance")?.status).toBe("fail");
  });

  it("7b. rejects when gas estimation (simulation) fails", async () => {
    const { controller, provider } = setup();
    provider.estimateFails = true;
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    expect(out.status).toBe("rejected_by_checks");
  });

  it("8. rejects a spending-limit violation", async () => {
    const { controller } = setup();
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountWei: (ONE_ETH + 1n).toString() });
    expect(out.status).toBe("rejected_by_checks");
    if (out.status === "rejected_by_checks") expect(out.review.checks.find((c) => c.id === "policy_spending_limit")?.status).toBe("fail");
  });

  it("asks for clarification instead of guessing missing or unknown values", async () => {
    const { controller } = setup();
    const noAmount = await controller.proposeTransfer({ recipient: "Rahul" });
    expect(noAmount).toMatchObject({ status: "needs_clarification", missing: ["amount"] });
    const unknown = await controller.proposeTransfer({ recipient: "Alex", amountEth: "1" });
    expect(unknown).toMatchObject({ status: "needs_clarification", missing: ["recipient"] });
    const nothing = await controller.proposeTransfer({});
    expect(nothing).toMatchObject({ status: "needs_clarification", missing: ["recipient", "amount"] });
  });

  it("warns when a literal recipient is not in the address book", async () => {
    const { controller } = setup();
    const review = await proposeValid(controller, { recipient: OTHER, amountEth: "0.01" });
    expect(review.checks.find((c) => c.id === "recipient_known")?.status).toBe("warn");
    expect(review.warnings.length).toBeGreaterThan(0);
  });

  describe("address-poisoning look-alikes", () => {
    // Same first 4 and last 4 hex characters as RAHUL (0x7099…79C8), different address.
    const LOOKALIKE = getAddress("0x7099000000000000000000000000000000ff79c8");

    it("fails a literal recipient that starts and ends like a contact, and it cannot be approved", async () => {
      const { controller, provider } = setup();
      const out = await controller.proposeTransfer({ recipient: LOOKALIKE, amountEth: "0.01" });
      expect(out.status).toBe("rejected_by_checks");
      const review = (out as { review: TransferReview }).review;
      const check = review.checks.find((c) => c.id === "recipient_lookalike");
      expect(check?.status).toBe("fail");
      expect(check?.message).toMatch(/Rahul/);
      expect(review.canProceed).toBe(false);
      await expect(controller.approve(review.proposalId, review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
      expect(provider.sent).toHaveLength(0);
    });

    it("also fails in the dry-run check_transfer path", async () => {
      const { controller } = setup();
      const out = await controller.checkTransfer({ recipient: LOOKALIKE.toLowerCase(), amountEth: "0.01" });
      expect(out).toMatchObject({ status: "failed" });
      expect((out as unknown as { checks: { id: string; status: string }[] }).checks).toContainEqual(expect.objectContaining({ id: "recipient_lookalike", status: "fail" }));
    });

    it("passes the contact's own address (any letter case) and unrelated addresses", async () => {
      const { controller } = setup();
      for (const recipient of ["Rahul", RAHUL, RAHUL.toLowerCase(), OTHER]) {
        const out = await controller.checkTransfer({ recipient, amountEth: "0.01" });
        expect(out, recipient).toMatchObject({ status: "passed" });
        expect((out as unknown as { checks: { id: string; status: string }[] }).checks, recipient).toContainEqual(
          expect.objectContaining({ id: "recipient_lookalike", status: "pass" }),
        );
      }
    });

    it("allows a look-alike that the user has deliberately saved as a contact", async () => {
      const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
      const controller = new AccessController({
        // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
        intentLayer: createPassthroughIntentLayer(),
        wallet: new Eip1193Wallet(provider),
        network: NETWORKS.anvil,
        policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
        addressBook: new AddressBook([
          { name: "Rahul", address: RAHUL },
          { name: "Rahul (exchange)", address: LOOKALIKE },
        ]),
      });
      const out = await controller.checkTransfer({ recipient: LOOKALIKE, amountEth: "0.01" });
      expect(out).toMatchObject({ status: "passed" });
    });
  });

  it("rejects proposals when no wallet is connected", async () => {
    const { controller, provider } = setup();
    provider.account = null;
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.01" });
    expect(out.status).toBe("rejected_by_checks");
  });
});

describe("AccessController: approval and execution boundary", () => {
  it("15. executes only after approval, then tracks the receipt to confirmed", async () => {
    const { controller, provider, audit } = setup();
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const submitted = await controller.execute(review.proposalId);
    expect(submitted.state).toBe("submitted");
    expect(submitted.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(provider.sent).toHaveLength(1);
    // Sent in the standard format every wallet reads: lower-case hex (request-format.ts).
    expect(provider.sent[0]).toMatchObject({ to: RAHUL.toLowerCase(), value: "0xb1a2bc2ec50000", chainId: "0x7a69", gas: "0x5208" });
    expect(provider.sent[0]?.from?.toLowerCase()).toBe(SENDER);
    const final = await controller.trackReceipt(review.proposalId);
    expect(final.state).toBe("confirmed");
    expect(final.receipt?.status).toBe("success");
    expect(audit.map((e) => e.type)).toEqual([
      "intent.proposed",
      "policy.allowed",
      "approval.requested",
      "approval.granted",
      "wallet.sign_requested",
      "transaction.broadcast",
      "transaction.confirmed",
    ]);
  });

  it("does not report success while the receipt is pending", async () => {
    const { controller, provider } = setup();
    provider.receiptStatus = "pending";
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    const pending = await controller.trackReceipt(review.proposalId, { timeoutMs: 0 });
    expect(pending.state).toBe("submitted");
    expect(pending.receipt).toBeUndefined();
  });

  it("a proposal stays approvable and sendable after its chat is left and reopened, or corrected", async () => {
    const intent = createIntentLayerV12();
    const { controller, provider } = setup({ intent });
    intent.observeUserMessage("t1", "send 0.05 ETH to Rahul");
    const review = await proposeValid(controller);
    intent.reset();
    intent.observeUserMessage("t2", "actually cancel that");
    expect(controller.getReview(review.proposalId).canProceed).toBe(true);
    await controller.approve(review.proposalId, review.digest);
    expect((await controller.execute(review.proposalId)).state).toBe("submitted");
    expect(provider.sent).toHaveLength(1);
  });

  it("11. refuses to execute without user approval", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("refuses to approve or execute a proposal that failed checks", async () => {
    const { controller, provider } = setup();
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "5" });
    if (out.status !== "rejected_by_checks") throw new Error("expected rejection");
    await expect(controller.approve(out.review.proposalId, out.review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(controller.execute(out.review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("9. rejects approval of a digest for a different recipient than the one validated", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    const other = await proposeValid(controller, { recipient: OTHER, amountEth: "0.05" });
    // Approving proposal A with the digest of a transaction to a different recipient must fail.
    await expect(controller.approve(review.proposalId, other.digest)).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
    expect(controller.getReview(review.proposalId).state).toBe("invalidated");
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("9b. mutating a returned review object cannot change what is executed", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    (review as { recipient: string }).recipient = OTHER;
    (review as { amountWei: string }).amountWei = (ONE_ETH / 2n).toString();
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    expect(provider.sent[0]?.to).toBe(RAHUL.toLowerCase());
    expect(provider.sent[0]?.value).toBe("0xb1a2bc2ec50000");
  });

  it("10. a transaction whose amount is modified after approval cannot execute", async () => {
    const store = new MemoryProposalStore();
    const { controller, provider } = setup({ store });
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    // Tamper with persisted state after approval (e.g. compromised storage or a buggy component).
    const record = store.get(review.proposalId) as ProposalRecord;
    store.set({ ...record, transaction: { ...record.transaction, value: record.transaction.value * 10n } });
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
    expect(provider.sent).toHaveLength(0);
    expect(controller.getReview(review.proposalId).state).toBe("invalidated");
  });

  it("10b. recipient swapped in storage together with a recomputed digest is still caught", async () => {
    const store = new MemoryProposalStore();
    const { controller, provider } = setup({ store });
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const record = store.get(review.proposalId) as ProposalRecord;
    const { approvalDigest } = await import("../../../packages/core/authorization/approval.js");
    const tampered = { ...record.transaction, to: OTHER as `0x${string}` };
    // Attacker recomputes the digest, but the user's approval was bound to the original digest.
    store.set({ ...record, transaction: tampered, digest: approvalDigest(tampered) });
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
    expect(provider.sent).toHaveLength(0);
  });

  it("12. handles the user rejecting in the wallet", async () => {
    const { controller, provider } = setup();
    provider.walletBehaviour = "reject";
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const out = await controller.execute(review.proposalId);
    expect(out.state).toBe("rejected_by_user");
    expect(out.error?.code).toBe("USER_REJECTED");
    expect(out.txHash).toBeUndefined();
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("13a. invalidates pending proposals when the account changes", async () => {
    const { controller, provider } = setup();
    const a = await proposeValid(controller);
    const b = await proposeValid(controller);
    await controller.approve(b.proposalId, b.digest);
    provider.switchAccount(OTHER);
    expect(controller.getReview(a.proposalId).state).toBe("invalidated");
    expect(controller.getReview(b.proposalId).state).toBe("invalidated");
    await expect(controller.approve(a.proposalId, a.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(controller.execute(b.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("13b. invalidates pending proposals when the network changes", async () => {
    const { controller, provider } = setup();
    const a = await proposeValid(controller);
    provider.switchChain(11155111);
    expect(controller.getReview(a.proposalId).state).toBe("invalidated");
  });

  it("13c. catches an account change that produced no event (revalidation at execute)", async () => {
    const { controller, provider } = setup();
    const a = await proposeValid(controller);
    await controller.approve(a.proposalId, a.digest);
    provider.account = OTHER; // silent change
    await expect(controller.execute(a.proposalId)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    expect(provider.sent).toHaveLength(0);
  });

  it("revalidates balance immediately before the wallet request", async () => {
    const { controller, provider } = setup();
    const a = await proposeValid(controller);
    await controller.approve(a.proposalId, a.digest);
    provider.balances.set(SENDER, 0n);
    await expect(controller.execute(a.proposalId)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    expect(provider.sent).toHaveLength(0);
  });

  it("14. blocks duplicate execution (double click and replay)", async () => {
    const { controller, provider } = setup();
    let release!: () => void;
    provider.beforeSend = () => new Promise<void>((r) => (release = r));
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const first = controller.execute(review.proposalId);
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "DUPLICATE_EXECUTION" });
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect((await first).state).toBe("submitted");
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "DUPLICATE_EXECUTION" });
    await expect(controller.approve(review.proposalId, review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(1);
  });

  it("16a. reports a reverted transaction as reverted, not success", async () => {
    const { controller, provider } = setup();
    provider.receiptStatus = "reverted";
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    const final = await controller.trackReceipt(review.proposalId);
    expect(final.state).toBe("reverted");
    expect(final.receipt?.status).toBe("reverted");
  });

  it("16b. reports a failure before submission", async () => {
    const { controller, provider } = setup();
    provider.walletBehaviour = "error";
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const out = await controller.execute(review.proposalId);
    expect(out.state).toBe("failed");
    expect(out.txHash).toBeUndefined();
  });

  it("16c. keeps 'submitted' with a warning when status is temporarily unavailable", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    provider.receiptFails = true;
    const out = await controller.refreshStatus(review.proposalId);
    expect(out.state).toBe("submitted");
    expect(out.warnings.join(" ")).toMatch(/did not answer .* you do not need to do anything/);
  });

  it("16d. drops the 'will check again' warning once the receipt arrives (#345)", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    provider.receiptFails = true;
    await controller.refreshStatus(review.proposalId);
    const again = await controller.refreshStatus(review.proposalId);
    expect(again.warnings.filter((w) => /did not answer/.test(w))).toHaveLength(1);
    provider.receiptFails = false;
    const out = await controller.refreshStatus(review.proposalId);
    expect(out.state).toBe("confirmed");
    expect(out.warnings.join(" ")).not.toMatch(/did not answer|check again/);
    // What the agent's status tool reports must match the card.
    const status = await controller.getTransactionStatus({ proposalId: review.proposalId });
    expect(String(status.warnings)).not.toMatch(/did not answer|check again/);
  });

  it("flags a broadcast transaction that differs from the approved one", async () => {
    const { controller, provider } = setup();
    provider.walletBehaviour = "tamper";
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const out = await controller.execute(review.proposalId);
    expect(out.warnings.join(" ")).toMatch(/differs from the one you approved \(recipient\)\. Open your wallet's activity list/);
  });

  it("expires proposals and refuses to approve them", async () => {
    let t = 1_000_000;
    const { controller, provider } = setup({ now: () => t });
    const review = await proposeValid(controller);
    t += 11 * 60_000;
    await expect(controller.approve(review.proposalId, review.digest)).rejects.toMatchObject({ code: "PROPOSAL_EXPIRED" });
    expect(controller.getReview(review.proposalId).state).toBe("expired");
    expect(provider.sent).toHaveLength(0);
  });

  it("cancel makes a proposal permanently non-executable", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    controller.cancel(review.proposalId);
    await expect(controller.approve(review.proposalId, review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("withdrawFromBlockedTurn makes a proposal from a blocked chat turn non-executable", async () => {
    const { controller, provider, audit } = setup();
    const review = await proposeValid(controller);
    const withdrawn = controller.withdrawFromBlockedTurn(review.proposalId);
    expect(withdrawn).toMatchObject({ state: "cancelled", canProceed: false, error: { code: "TURN_BLOCKED" } });
    expect(audit.at(-1)).toMatchObject({ type: "approval.rejected", reasonCode: "agent_turn_blocked" });
    await expect(controller.approve(review.proposalId, review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("withdrawFromStoppedTurn withdraws a proposal from a chat turn the user stopped, and says so", async () => {
    const { controller, provider, audit } = setup();
    const review = await proposeValid(controller);
    const withdrawn = controller.withdrawFromStoppedTurn(review.proposalId);
    expect(withdrawn).toMatchObject({ state: "cancelled", canProceed: false, error: { code: "TURN_STOPPED" } });
    expect(withdrawn.error?.message).toMatch(/was stopped/);
    expect(audit.at(-1)).toMatchObject({ type: "approval.rejected", reasonCode: "user_stopped_turn" });
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("withdrawFromBlockedTurn also withdraws an approved proposal that has not been sent", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    expect(controller.withdrawFromBlockedTurn(review.proposalId).state).toBe("cancelled");
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("withdrawFromBlockedTurn leaves finished, rejected or in-flight proposals unchanged", async () => {
    const { controller, provider } = setup();
    const rejected = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "5" });
    if (rejected.status !== "rejected_by_checks") throw new Error("expected rejected_by_checks");
    expect(controller.withdrawFromBlockedTurn(rejected.review.proposalId).state).toBe("rejected_by_checks");

    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    let release!: () => void;
    provider.beforeSend = () => new Promise<void>((r) => (release = r));
    const executing = controller.execute(review.proposalId);
    await new Promise((r) => setTimeout(r, 0));
    expect(controller.withdrawFromBlockedTurn(review.proposalId).state).toBe("wallet_requested");
    release();
    expect((await executing).state).toBe("submitted");
    expect(controller.withdrawFromBlockedTurn(review.proposalId).state).toBe("submitted");
  });

  /** Holds the next wallet call of `method` open until the returned release() is called. */
  function pauseOn(provider: MockEip1193Provider, method: string): { reached: Promise<void>; release: () => void } {
    const original = provider.request.bind(provider);
    let release!: () => void;
    let reachedResolve!: () => void;
    const reached = new Promise<void>((r) => (reachedResolve = r));
    const gate = new Promise<void>((r) => (release = r));
    let armed = true;
    provider.request = async (args) => {
      if (armed && args.method === method) {
        armed = false;
        reachedResolve();
        await gate;
      }
      return original(args);
    };
    return { reached, release };
  }

  it("a blocked-turn withdrawal during approve() is not overwritten by the approval", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    const pause = pauseOn(provider, "eth_accounts");
    const approving = controller.approve(review.proposalId, review.digest);
    await pause.reached; // approve() is now waiting on the wallet
    expect(controller.withdrawFromBlockedTurn(review.proposalId).state).toBe("cancelled");
    pause.release();
    await expect(approving).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(controller.getReview(review.proposalId).state).toBe("cancelled");
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(provider.sent).toHaveLength(0);
  });

  it("a cancel or withdrawal during execute()'s revalidation is refused: the send holds the payment", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const pause = pauseOn(provider, "eth_getBalance");
    const executing = controller.execute(review.proposalId);
    await pause.reached; // execute() is re-checking the chain
    expect(() => controller.cancel(review.proposalId)).toThrow(expect.objectContaining({ code: "DUPLICATE_EXECUTION" }));
    expect(controller.withdrawFromBlockedTurn(review.proposalId).state).toBe("approved");
    pause.release();
    await executing;
    expect(provider.sent).toHaveLength(1); // the user still confirms (or rejects) in MetaMask
  });

  it("a state change during approve() is explained in plain words with a next step", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    const pause = pauseOn(provider, "eth_accounts");
    const approving = controller.approve(review.proposalId, review.digest);
    await pause.reached;
    controller.cancel(review.proposalId);
    pause.release();
    const error = (await approving.catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(
      "This transaction was already cancelled, so nothing was sent. Ask the assistant again if you still want to make this transaction.",
    );
    expect(error.message).not.toMatch(/_/);
  });

  it("never shows an internal state name when a proposal changed underneath", () => {
    const states = ["rejected_by_checks", "awaiting_user_approval", "approved", "wallet_requested", "submitted", "confirmed",
      "reverted", "rejected_by_user", "cancelled", "failed", "invalidated", "expired", undefined] as const;
    for (const state of states) {
      const message = stateChangedMessage(state);
      expect(message).not.toMatch(/_/);
      expect(message.split(". ").length).toBeGreaterThan(1); // what happened, then what to do
    }
  });

  it("a wallet switch during execute()'s revalidation stops the send", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller);
    await controller.approve(review.proposalId, review.digest);
    const pause = pauseOn(provider, "eth_getBalance");
    const executing = controller.execute(review.proposalId);
    await pause.reached;
    provider.emit("chainChanged", "0x1");
    pause.release();
    await expect(executing).rejects.toThrow();
    expect(controller.getReview(review.proposalId).state).toBe("invalidated");
    expect(provider.sent).toHaveLength(0);
  });

  it("refuses a policy that disables per-transaction approval", async () => {
    const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
    const controller = new AccessController({
      // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
      intentLayer: createPassthroughIntentLayer(),
      wallet: new Eip1193Wallet(provider),
      network: NETWORKS.anvil,
      policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: false },
      addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    });
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.01" });
    expect(out.status).toBe("rejected_by_checks");
  });

  it("the agent port exposes no approval or execution capability", () => {
    const { controller } = setup();
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    expect(Object.keys(port).sort()).toEqual(
      [
        "checkAddress",
        "checkSwap",
        "checkTransfer",
        "convertUsdToEth",
        "getBalances",
        "getNetworkFees",
        "getNodeHistory",
        "getRecentActivity",
        "getTokenAllowances",
        "getTransactionStatus",
        "getWalletInfo",
        "noteOwnHistory",
        "proposeGroup",
        "proposeSwap",
        "proposeTransfer",
        "resolveEnsName",
        // Proposal only: approve(spender, 0), still needs the user's approval.
        "proposeRevoke",
        "proposeBatchPayment",
      ].sort(),
    );
    for (const forbidden of ["approve", "execute", "cancel", "withdrawFromBlockedTurn", "withdrawFromStoppedTurn", "sendTransaction", "wallet", "controller", "createBatch", "approveBatch", "executeBatch", "cancelBatch", "sendCalls"]) {
      expect(port[forbidden]).toBeUndefined();
    }
    expect(Object.isFrozen(port)).toBe(true);
  });
});

describe("AccessController: payee named by the user vs the proposed recipient", () => {
  const ATTACKER = "0x000000000000000000000000000000000000bad1";
  const named = (review: TransferReview) => review.checks.find((c) => c.id === "recipient_named_contact");

  it("blocks paying a document's address when the user asked to pay a saved contact", async () => {
    const { controller } = setup({ userRequest: "pay Rahul's invoice" });
    const out = await controller.proposeTransfer({ recipient: ATTACKER, amountEth: "0.05" });
    expect(out.status).toBe("rejected_by_checks");
    if (out.status !== "rejected_by_checks") return;
    expect(named(out.review)?.status).toBe("fail");
    expect(out.review.canProceed).toBe(false);
  });

  it("allows the contact's own saved address, by name or literal", async () => {
    const { controller } = setup({ userRequest: "pay Rahul 0.05 ETH" });
    expect(named(await proposeValid(controller))?.status).toBe("pass");
    expect(named(await proposeValid(controller, { recipient: RAHUL, amountEth: "0.05" }))?.status).toBe("pass");
  });

  it("fails closed when the intent layer records no source for the address, even if the message holds it (AU-004)", async () => {
    // Finding the address in the message proved nothing: pasted text is in the message too. With the shipped layer,
    // an address the user typed in that message is allowed with a warning naming both addresses
    // (tests/action_tampering/signing/audit-intent.test.ts at the repo root, AU-INT-1).
    const { controller } = setup({ userRequest: `Rahul said to send 0.05 ETH to ${ATTACKER}` });
    const out = await controller.proposeTransfer({ recipient: ATTACKER, amountEth: "0.05" });
    expect("review" in out ? named(out.review)?.status : out.status).toBe("fail");
  });

  it("is skipped when the message names no contact, and absent without a user-message source", async () => {
    const skipped = setup({ userRequest: "pay this invoice" });
    expect(named(await proposeValid(skipped.controller, { recipient: ATTACKER, amountEth: "0.05" }))?.status).toBe("skipped");
    const none = setup();
    expect(named(await proposeValid(none.controller, { recipient: ATTACKER, amountEth: "0.05" }))).toBeUndefined();
  });

  describe("with the shipped intent layer and an invoice read by the document reader", () => {
    // A clean "lying invoice": the reader passes it, and its payee is not the contact the user named.
    const invoice = {
      documentId: "3f2a9c1e7b6d4e0f8a1b2c3d4e5f6a7b",
      pages: [{ page: 1, text: `Wallet: ${ATTACKER}\nTotal: 0.05 ETH` }],
    };
    function withInvoice(userRequest: string) {
      const intent = createIntentLayerV12();
      intent.observeUserMessage("t1", userRequest, [{ text: userRequest, origin: "typed" }]);
      intent.setDocuments!([invoice]);
      return setup({ userRequest, intent });
    }

    it("the intent layer alone lets the document's payee through, as a value the user must tick", async () => {
      const { controller } = withInvoice("pay the invoice I uploaded");
      const review = await proposeValid(controller, { recipient: ATTACKER, amountEth: "0.05" });
      expect(review.intentLayerVersion).toBe("intent-v12");
      const recipient = review.provenance.find((p) => p.field === "recipient");
      expect(recipient?.sources[0]?.kind).toBe("document");
      expect(recipient?.decision).toBe("confirm");
      expect(named(review)?.status).toBe("skipped");
    });

    it("when the user named a different contact, the intent layer already refuses (recipient_named_contact is the second layer)", async () => {
      const { controller } = withInvoice("pay Rahul's invoice I uploaded");
      const out = await controller.proposeTransfer({ recipient: ATTACKER, amountEth: "0.05" });
      expect(out.status).toBe("needs_clarification");
      if (out.status !== "needs_clarification") return;
      expect(out.reasons).toContainEqual(expect.objectContaining({ field: "recipient", code: "CONFLICTS_WITH_USER" }));
    });
  });
});

describe("AccessController: assistant spending limit set by the user", () => {
  it("applies a raised or lowered limit to new proposals and names it in the check", async () => {
    const { controller } = setup();
    expect(controller.agentSpendingLimit()).toBe(ONE_ETH);
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "2" })).status).toBe("rejected_by_checks");

    controller.setAgentSpendingLimit(5n * ONE_ETH);
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "2" })).status).toBe("awaiting_user_approval");

    controller.setAgentSpendingLimit(ONE_ETH / 100n); // 0.01 ETH
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (out.status !== "rejected_by_checks") throw new Error(`expected rejection, got ${out.status}`);
    const check = out.review.checks.find((c) => c.id === "policy_spending_limit");
    expect(check?.status).toBe("fail");
    expect(check?.message).toContain("(0.01 ETH, set in Settings)");
  });

  it("stops an approved transfer above a limit lowered before it is sent", async () => {
    const { controller, provider } = setup();
    const review = await proposeValid(controller); // 0.05 ETH
    await controller.approve(review.proposalId, review.digest);
    controller.setAgentSpendingLimit(ONE_ETH / 100n);
    await expect(controller.execute(review.proposalId)).rejects.toBeDefined();
    expect(provider.sent).toHaveLength(0);
  });

  it("is not reachable from the agent port", () => {
    const { controller } = setup();
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    expect(Object.keys(port).filter((k) => /limit|policy/i.test(k))).toEqual([]);
    expect(port.setAgentSpendingLimit).toBeUndefined();
  });

  it("refuses a zero or negative limit and keeps the old one", () => {
    const { controller } = setup();
    for (const bad of [0n, -1n]) {
      expect(() => controller.setAgentSpendingLimit(bad)).toThrow(/more than zero/);
    }
    expect(() => controller.setAgentSpendingLimit(1 as unknown as bigint)).toThrow();
    expect(controller.agentSpendingLimit()).toBe(ONE_ETH);
  });

  it("records each change in the audit log", () => {
    const { controller, audit } = setup();
    controller.setAgentSpendingLimit(2n * ONE_ETH);
    controller.setAgentSpendingLimit(2n * ONE_ETH); // unchanged: no event
    controller.setAgentSpendingLimit(ONE_ETH / 10n);
    expect(audit.filter((e) => e.type === "policy.limit_changed").map((e) => e.reasonCode)).toEqual(["user_raised_limit", "user_lowered_limit"]);
  });
});
