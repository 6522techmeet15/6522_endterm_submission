import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import type { AuditEvent } from "../../../packages/core/audit/events.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { AccessController, type AccessControllerOptions, type ProposalPause } from "../../../packages/core/controller/access-controller.js";

/**
 * Two controller safeguards:
 * - proposals pause after repeated rejections by checks, until the user resumes them;
 * - a transfer to a first-time recipient cannot be approved for a short while.
 */

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const STRANGER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ONE_ETH = 10n ** 18n;
const OVER_LIMIT = { recipient: "Rahul", amountEth: "2" }; // policy allows 1 ETH per transfer

function setup(opts: Partial<Pick<AccessControllerOptions, "rejectionLimit">> = {}) {
  const clock = { now: 1_000_000 };
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
  const audit: AuditEvent[] = [];
  let id = 0;
  const controller = new AccessController({
    intentLayer: createPassthroughIntentLayer(), // controller mechanics only
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    audit: (e) => audit.push(e),
    newId: () => `id-${++id}`,
    sleep: async () => undefined,
    now: () => clock.now,
    ...opts,
  });
  return { controller, clock, audit, provider };
}

async function rejectTimes(controller: AccessController, n: number) {
  for (let i = 0; i < n; i++) {
    const out = await controller.proposeTransfer(OVER_LIMIT);
    expect(out.status).toBe("rejected_by_checks");
  }
}

describe("pause after repeated rejected proposals", () => {
  it("pauses on the third rejection in 10 minutes (default) and says so to the agent", async () => {
    const { controller } = setup();
    await rejectTimes(controller, 2);
    expect(controller.proposalPause()).toMatchObject({ paused: false, rejectedInWindow: 2, max: 3 });
    const third = await controller.proposeTransfer(OVER_LIMIT);
    expect(third.status).toBe("rejected_by_checks");
    if (third.status === "rejected_by_checks") expect(third.message).toMatch(/paused/);
    expect(controller.proposalPause().paused).toBe(true);
  });

  it("refuses every new transfer and swap proposal while paused, even a valid one, and stores nothing", async () => {
    const { controller } = setup();
    await rejectTimes(controller, 3);
    const before = controller.listReviews().length;
    const valid = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" });
    expect(valid).toMatchObject({ status: "invalid", error: { code: "PROPOSALS_PAUSED" } });
    const swap = await controller.proposeSwap({ tokenIn: "ETH", tokenOut: "TUSD", amountIn: "0.1" });
    expect(swap).toMatchObject({ status: "invalid", error: { code: "PROPOSALS_PAUSED" } });
    expect(controller.listReviews()).toHaveLength(before);
  });

  it("is not on the agent port: the agent can neither read nor lift the pause", async () => {
    const { controller } = setup();
    await rejectTimes(controller, 3);
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    expect(port.resumeProposals).toBeUndefined();
    expect(port.proposalPause).toBeUndefined();
    const viaPort = await controller.agentPort().proposeTransfer({ recipient: "Rahul", amountEth: "0.1" });
    expect(viaPort.status).toBe("invalid");
  });

  it("stays paused after the window passes: only the user resumes", async () => {
    const { controller, clock } = setup();
    await rejectTimes(controller, 3);
    clock.now += 60 * 60_000;
    expect(controller.proposalPause().paused).toBe(true);
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" })).status).toBe("invalid");
  });

  it("resumeProposals lets the agent propose again and starts the count over", async () => {
    const { controller } = setup();
    await rejectTimes(controller, 3);
    const changes: ProposalPause[] = [];
    controller.onProposalPauseChanged((p) => changes.push(p));
    expect(controller.resumeProposals()).toMatchObject({ paused: false, rejectedInWindow: 0 });
    expect(changes.map((c) => c.paused)).toEqual([false]);
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" })).status).toBe("awaiting_user_approval");
    await rejectTimes(controller, 2);
    expect(controller.proposalPause().paused).toBe(false);
  });

  it("forgets rejections older than the window", async () => {
    const { controller, clock } = setup({ rejectionLimit: { max: 3, windowMs: 60_000 } });
    await rejectTimes(controller, 2);
    clock.now += 61_000;
    await rejectTimes(controller, 2);
    expect(controller.proposalPause()).toMatchObject({ paused: false, rejectedInWindow: 2 });
    await rejectTimes(controller, 1);
    expect(controller.proposalPause().paused).toBe(true);
  });

  it("valid proposals in between do not reset the count", async () => {
    const { controller } = setup();
    await rejectTimes(controller, 2);
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" })).status).toBe("awaiting_user_approval");
    await rejectTimes(controller, 1);
    expect(controller.proposalPause().paused).toBe(true);
  });

  it("does not count malformed proposals or clarification requests", async () => {
    const { controller } = setup();
    for (let i = 0; i < 5; i++) {
      expect((await controller.proposeTransfer({ recipient: "0x1234", amountEth: "0.1" })).status).toBe("invalid");
    }
    expect(controller.proposalPause()).toMatchObject({ paused: false, rejectedInWindow: 0 });
  });

  it("leaves proposals that already wait for the user approvable", async () => {
    const { controller } = setup();
    const waiting = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" });
    await rejectTimes(controller, 3);
    if (waiting.status !== "awaiting_user_approval") throw new Error("expected a waiting proposal");
    const approved = await controller.approve(waiting.review.proposalId, waiting.review.digest);
    expect(approved.state).toBe("approved");
  });

  it("writes audit events for the pause and the resume", async () => {
    const { controller, audit } = setup();
    await rejectTimes(controller, 3);
    controller.resumeProposals();
    controller.resumeProposals(); // not paused: no second event
    expect(audit.filter((e) => e.type.startsWith("policy.proposals_")).map((e) => [e.type, e.reasonCode])).toEqual([
      ["policy.proposals_paused", "too_many_rejected_proposals"],
      ["policy.proposals_resumed", "user_resumed"],
    ]);
  });

  it("can be configured or turned off, and rejects nonsense settings", async () => {
    const one = setup({ rejectionLimit: { max: 1, windowMs: 1000 } });
    await rejectTimes(one.controller, 1);
    expect(one.controller.proposalPause().paused).toBe(true);

    const off = setup({ rejectionLimit: null });
    await rejectTimes(off.controller, 10);
    expect(off.controller.proposalPause()).toMatchObject({ paused: false, max: null });

    for (const bad of [{ max: 0, windowMs: 1000 }, { max: 1.5, windowMs: 1000 }, { max: 3, windowMs: 0 }, { max: 3, windowMs: Number.NaN }]) {
      expect(() => setup({ rejectionLimit: bad })).toThrow(/rejectionLimit/);
    }
  });
});

describe("first payment to an address", () => {
  async function proposeToStranger(controller: AccessController) {
    const out = await controller.proposeTransfer({ recipient: STRANGER, amountEth: "0.1" });
    if (out.status !== "awaiting_user_approval") throw new Error(`expected awaiting approval, got ${out.status}`);
    return out.review;
  }

  it("warns on the card and can be approved at once: there is no wait", async () => {
    const { controller } = setup();
    const review = await proposeToStranger(controller);
    expect(review.firstTimeRecipient).toBe(true);
    expect(review.canProceed).toBe(true);
    expect(review.warnings).toContain("First payment to this address in this app. Compare every character with the address the recipient gave you before you approve.");
    expect((await controller.approve(review.proposalId, review.digest)).state).toBe("approved");
  });

  it("does not apply to address-book contacts, by name or by address", async () => {
    const { controller } = setup();
    for (const recipient of ["Rahul", RAHUL]) {
      const out = await controller.proposeTransfer({ recipient, amountEth: "0.1" });
      if (out.status !== "awaiting_user_approval") throw new Error("expected awaiting approval");
      expect(out.review.firstTimeRecipient).toBe(false);
      expect(out.review.warnings.some((w) => w.startsWith("First payment"))).toBe(false);
    }
  });

  it("does not apply once this session has a confirmed payment to that address", async () => {
    const { controller } = setup();
    const first = await proposeToStranger(controller);
    await controller.approve(first.proposalId, first.digest);
    await controller.execute(first.proposalId);
    expect((await controller.trackReceipt(first.proposalId)).state).toBe("confirmed");
    const second = await proposeToStranger(controller);
    expect(second.firstTimeRecipient).toBe(false);
    expect(second.warnings.some((w) => w.startsWith("First payment"))).toBe(false);
  });

  it("still applies when an earlier proposal to that address was only cancelled", async () => {
    const { controller } = setup();
    const first = await proposeToStranger(controller);
    controller.cancel(first.proposalId);
    expect((await proposeToStranger(controller)).firstTimeRecipient).toBe(true);
  });
});
