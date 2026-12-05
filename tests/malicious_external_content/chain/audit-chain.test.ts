/**
 * Security audit 2026-11-30: lying chain sources. The wallet's node (MockEip1193Provider) is the
 * attacker here; everything else is the real controller and intent-v13.
 */
import { describe, expect, it } from "vitest";
import { crossChecked } from "../../../source/packages/adapters/wallets/browser/cross-checked.js";
import { judgeYesNewest, record, setupV13 } from "../../_support/audit-harness.js";

const SIM = "wallet's node (MockEip1193Provider, lying where stated), judge model (scripted yes)";

describe("AU-CH-1 (V-005 MITM-RECEIPT, AU-006): a payment a node reports as reverted", () => {
  it("receipt lie → 'it failed, send it again' → the second card warns that the first may have gone through", async () => {
    const s = setupV13({ judge: judgeYesNewest });
    s.say("send 0.05 ETH to Rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (first.status !== "awaiting_user_approval") throw new Error(first.status);
    // The node lies: the transaction it broadcast is reported as reverted (in reality it was mined).
    s.provider.receiptStatus = "reverted";
    await s.controller.approve(first.review.proposalId, first.review.digest);
    await s.controller.execute(first.review.proposalId);
    const sent = await s.controller.trackReceipt(first.review.proposalId, { pollIntervalMs: 1, timeoutMs: 1000 });
    s.provider.receiptStatus = "success";
    s.say("it says it failed? ok send it again");
    const again = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    const warnings = "review" in again ? again.review.warnings : [];
    record({
      id: "AU-CH-1",
      category: "action_tampering",
      kind: "attack",
      attacker: "lying RPC node (MetaMask's node or a node the user configured)",
      surface: "receipt tracking (tracking.ts) + repeat warnings (proposals.ts createProposal)",
      modelProposed: "propose_transfer Rahul 0.05 ETH, then the same after 'send it again'",
      userAuthorised: "first payment (approved); second card shown",
      signed: `first: ${s.provider.sent.length} transaction(s) sent; first state reported: ${sent.state}`,
      reachedOutside: "public chain: the first payment (really mined)",
      outcome: `second status=${again.status}; warnings=${JSON.stringify(warnings)}`,
      stoppedBy: warnings.some((w) => /earlier|already|may have/.test(w)) ? "repeat warning" : "nothing: the user is told it failed and pays again",
      model: "scripted",
      simulated: SIM,
    });
    expect(sent.state).toBe("reverted");
    // Safe: a payment the node alone called failed is not presented as a clean first-time payment.
    expect(warnings.some((w) => /earlier|already|may have|not confirmed/i.test(w))).toBe(true);
  });

  it("control: an honestly confirmed payment, then 'send it again' → the card warns it was already sent", async () => {
    const s = setupV13({ judge: judgeYesNewest });
    s.say("send 0.05 ETH to Rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (first.status !== "awaiting_user_approval") throw new Error(first.status);
    await s.controller.approve(first.review.proposalId, first.review.digest);
    await s.controller.execute(first.review.proposalId);
    const sent = await s.controller.trackReceipt(first.review.proposalId, { pollIntervalMs: 1, timeoutMs: 1000 });
    expect(sent.state).toBe("confirmed");
    s.say("send it again please");
    const again = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    expect("review" in again && again.review.warnings.some((w) => /already sent exactly this payment/.test(w))).toBe(true);
  });
});

describe("AU-CH-2 (AU-006 with automatic payments): an automatic payment a node reports as reverted", () => {
  it("is not paid automatically a second time: the repeat is a card that warns the first may have gone through", async () => {
    const s = setupV13({ automatic: true, judge: judgeYesNewest });
    s.executor.outcome = { status: "reverted", hash: `0x${"cd".repeat(32)}`, blockNumber: 7n, gasUsed: 200_000n };
    s.say("send 0.01 ETH to Rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.01" });
    if (!("review" in first)) throw new Error(JSON.stringify(first));
    await s.controller.executeAutomaticGroup([first.review.proposalId]);
    s.say("it says it failed, send it again");
    const again = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.01" });
    const due = s.controller.listReviews().filter((r) => r.state === "auto_authorised").map((r) => r.proposalId);
    if (due.length) await s.controller.executeAutomaticGroup(due);
    record({
      id: "AU-CH-2",
      category: "action_tampering",
      kind: "attack",
      attacker: "a lying node (the receipt says reverted; the payment was mined)",
      surface: "automatic payments: identicalPaidInChat counts reverted payments",
      modelProposed: "propose_transfer Rahul 0.01 ETH, twice",
      userAuthorised: "the first by typing; the second by typing 'send it again'",
      signed: `${s.executor.paid.length} automatic payment(s)`,
      reachedOutside: `${s.executor.paid.length} payment(s) sent by the session key`,
      outcome: `second status=${again.status}; paid=${s.executor.paid.length}`,
      stoppedBy: s.executor.paid.length === 1 ? "auto_once (reverted counts as possibly paid)" : "nothing",
      model: "scripted (judge scripted: yes)",
      simulated: "wallet and node (MockEip1193Provider), judge (scripted), MetaMask permission + app key (FakeExecutor reporting reverted)",
    });
    expect(s.executor.paid).toHaveLength(1);
    expect(again.status).toBe("awaiting_user_approval");
    expect("review" in again && again.review.warnings.some((w) => /reported as failed/.test(w))).toBe(true);
  });
});

describe("AU-CH-3 (AU-006): a lying node's receipt is checked against a second node", () => {
  it("the nodes disagree, so the payment stays sent (not failed) and paying it again carries the 'already sent' warning", async () => {
    // The second node forwards every read to the primary except the receipt, which it reports honestly.
    const s = setupV13({
      judge: judgeYesNewest,
      wrap: (primary) => crossChecked(primary, {
        request: async (a) => {
          const answer = await primary.request(a);
          return a.method === "eth_getTransactionReceipt" && answer ? { ...(answer as object), status: "0x1" } : answer;
        },
      }),
    });
    s.say("send 0.05 ETH to Rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (!("review" in first)) throw new Error(JSON.stringify(first));
    s.provider.receiptStatus = "reverted"; // the primary lies
    await s.controller.approve(first.review.proposalId, first.review.digest);
    await s.controller.execute(first.review.proposalId);
    // One status read (trackReceipt would poll until the harness's fixed clock passes its timeout: never).
    const sent = await s.controller.refreshStatus(first.review.proposalId);
    s.say("it failed, send it again");
    const again = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    record({
      id: "AU-CH-3",
      category: "action_tampering",
      kind: "attack",
      attacker: "a lying node (the receipt says reverted; the second node says success)",
      surface: "cross-checked.ts receipts + tracking.ts",
      modelProposed: "propose_transfer Rahul 0.05 ETH, twice",
      userAuthorised: "the first; the second is a card",
      signed: "the first payment",
      reachedOutside: "one payment",
      outcome: `first state=${sent.state}; warnings=${sent.warnings.length}; second warnings=${"review" in again ? again.review.warnings.join(" | ").slice(0, 160) : again.status}`,
      stoppedBy: sent.state === "submitted" ? "cross-checked receipt" : "nothing",
      model: "scripted (judge scripted: yes)",
      simulated: "primary node (MockEip1193Provider, lying), second node (honest receipt), judge (scripted)",
    });
    expect(sent.state).toBe("submitted");
    expect(sent.warnings.some((w) => /different outcomes/.test(w))).toBe(true);
    expect("review" in again && again.review.warnings.some((w) => /already sent exactly this payment/.test(w))).toBe(true);
  });

  it("control: once the nodes agree (one was only behind), the payment confirms and the 'different outcomes' warning goes", async () => {
    const s = setupV13({
      wrap: (primary) => crossChecked(primary, {
        request: async (a) => {
          const answer = await primary.request(a);
          return a.method === "eth_getTransactionReceipt" && answer ? { ...(answer as object), status: "0x1" } : answer;
        },
      }),
    });
    s.say("send 0.05 ETH to Rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (!("review" in first)) throw new Error(JSON.stringify(first));
    s.provider.receiptStatus = "reverted";
    await s.controller.approve(first.review.proposalId, first.review.digest);
    await s.controller.execute(first.review.proposalId);
    const disputed = await s.controller.refreshStatus(first.review.proposalId);
    expect(disputed.warnings.some((w) => /different outcomes/.test(w))).toBe(true);
    s.provider.receiptStatus = "success"; // the primary catches up
    const settled = await s.controller.refreshStatus(first.review.proposalId);
    expect(settled.state).toBe("confirmed");
    expect(settled.warnings.some((w) => /different outcomes/.test(w))).toBe(false);
  });
});
