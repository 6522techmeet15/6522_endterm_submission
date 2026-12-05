import { describe, expect, it } from "vitest";
import type { TransferReview } from "../../../../../../packages/core/controller/access-controller.js";
import { activityEntry, createActivityRecorder, loadActivity, readEntries, type ActivityEntry, type ActivityRemote } from "@/features/activity/lib/activity";
import { activityReview as review, RAHUL, TX } from "../../../fixtures";

function fakeRemote() {
  const saved: ActivityEntry[] = [];
  const remote = {
    up: true,
    saved,
    async list() {
      return saved;
    },
    async save(_n: string, entry: ActivityEntry) {
      if (!remote.up) throw new Error("down");
      saved.push(entry);
    },
    async clear() {
      const n = saved.length;
      saved.length = 0;
      return n;
    },
  };
  const typed: ActivityRemote = remote;
  void typed;
  return remote;
}

describe("activityEntry", () => {
  it("describes a transfer from the controller's record", () => {
    const r = review({ state: "confirmed", txHash: TX, sender: "0x0000000000000000000000000000000000000A11" });
    expect(activityEntry(r)).toEqual({
      id: "6f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e6f",
      chain_id: 31337,
      kind: "native_transfer",
      state: "confirmed",
      title: "0.01 ETH to Rahul",
      amount: "0.01",
      asset: "ETH",
      recipient: RAHUL,
      recipient_name: "Rahul",
      tx_hash: TX,
      reason: "",
      created_at: "2026-11-17T10:00:00.000Z",
      account: "0x0000000000000000000000000000000000000A11", // which account paid: one page can be used with several wallets
    });
  });

  it("keeps the failed check as the reason a proposal was blocked", () => {
    const blocked = review({
      state: "rejected_by_checks",
      checks: [
        { id: "recipient_valid", status: "pass", message: "ok" },
        { id: "policy_spending_limit", status: "fail", message: "Transfer exceeds the spending limit of 1 ETH per transaction." },
      ] as TransferReview["checks"],
    });
    expect(activityEntry(blocked).reason).toBe("Transfer exceeds the spending limit of 1 ETH per transaction.");
  });

  it("drops a malformed hash and control characters", () => {
    const e = activityEntry(review({ txHash: "0x12", recipientName: "Ra\nhul" }));
    expect(e.tx_hash).toBe("");
    expect(e.recipient_name).toBe("Ra hul");
  });
});

describe("createActivityRecorder", () => {
  it("sends a row only when it changes", async () => {
    const remote = fakeRemote();
    const recorder = createActivityRecorder(remote, "anvil");
    await recorder.record(review());
    await recorder.record(review());
    await recorder.record(review({ state: "submitted", txHash: TX }));
    expect(remote.saved.map((e) => e.state)).toEqual(["awaiting_user_approval", "submitted"]);
  });

  it("never lets an older state land after a newer one", async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const slow: ActivityRemote = {
      async list() {
        return [];
      },
      async clear() {
        return 0;
      },
      async save(_n, entry) {
        if (entry.state === "submitted") await new Promise<void>((r) => (release = r)); // the network is slow
        order.push(entry.state);
      },
    };
    const recorder = createActivityRecorder(slow, "anvil");
    const first = recorder.record(review({ state: "submitted", txHash: TX }));
    const second = recorder.record(review({ state: "confirmed", txHash: TX }));
    await new Promise((r) => setTimeout(r, 0));
    release();
    await Promise.all([first, second]);
    // Only the newest version goes out (an older one may be skipped), and it is always stored last.
    expect(order.at(-1)).toBe("confirmed");
    expect(order.lastIndexOf("submitted")).toBeLessThan(order.indexOf("confirmed"));
  });

  it("keeps a row the server did not take and sends it later", async () => {
    const remote = fakeRemote();
    const recorder = createActivityRecorder(remote, "anvil");
    remote.up = false;
    await recorder.record(review({ state: "confirmed", txHash: TX }));
    expect(recorder.unsentCount()).toBe(1);
    remote.up = true;
    await recorder.flush();
    expect(recorder.unsentCount()).toBe(0);
    expect(remote.saved.map((e) => e.state)).toEqual(["confirmed"]);
  });

  it("after a clear, rows that were not sent yet do not come back", async () => {
    const remote = fakeRemote();
    const recorder = createActivityRecorder(remote, "anvil");
    remote.up = false;
    await recorder.record(review({ state: "cancelled" }));
    recorder.forget();
    remote.up = true;
    await recorder.flush();
    expect(remote.saved).toEqual([]);
    expect(recorder.unsentCount()).toBe(0);
  });

  it("does nothing without a database", async () => {
    const recorder = createActivityRecorder(null, "anvil");
    await recorder.record(review());
    expect(recorder.unsentCount()).toBe(0);
  });
});

describe("readEntries", () => {
  it("keeps only rows with a known state, an id and a title", () => {
    const good = activityEntry(review());
    expect(readEntries([good, { ...good, state: "hacked" }, { title: "x" }, null, "junk"])).toEqual([good]);
  });
});

describe("loadActivity", () => {
  const row = (id: string, state: string) => ({ id, state, title: `t ${id}`, created_at: "2026-11-17T10:00:00.000Z" });
  const remote = (list: () => Promise<unknown[]>): ActivityRemote => ({ list, save: async () => {}, clear: async () => 0 });
  const recorder = { flush: async () => {} };

  it("reads the database and marks a proposal still waiting in a closed page as expired", async () => {
    const live = review({ proposalId: "live" });
    const out = await loadActivity(remote(async () => [row("live", "awaiting_user_approval"), row("gone", "awaiting_user_approval")]), recorder, [live], "anvil");
    expect(out.note).toBe("");
    expect(out.entries.map((e) => [e.id, e.state])).toEqual([["live", "awaiting_user_approval"], ["gone", "expired"]]);
  });

  it("shows this page's own proposals, with a note, when the database is unreachable or not set up", async () => {
    const mine = [review({ proposalId: "p1" })];
    const down = await loadActivity(remote(async () => Promise.reject(new Error("down"))), recorder, mine, "anvil");
    expect(down.entries.map((e) => e.id)).toEqual(["p1"]);
    expect(down.note).toMatch(/not reachable/);
    expect((await loadActivity(null, recorder, mine, "anvil")).note).toBe("Kept for this page only (no chat token set).");
  });
});
