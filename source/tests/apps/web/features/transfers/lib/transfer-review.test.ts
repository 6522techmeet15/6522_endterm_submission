import { describe, expect, it } from "vitest";
import type { TransferReview } from "../../../../../../packages/core/controller/access-controller.js";
import { pastedWarning, transferSteps, transferVerdict } from "@/features/transfers/lib/transfer-review";
import { noTicks as none, transferReview as review } from "../../../fixtures";

describe("transfer verdict and progress", () => {
  it("lists warnings and untrusted-token and tick requirements as things to check", () => {
    const r = review({
      checks: [{ id: "recipient_known", status: "warn", message: "Recipient is not in your address book." }],
      warnings: ["Recipient is not in your address book."],
      requiredConfirmations: [{ field: "recipient", prompt: "The recipient comes from a document." }],
      needsTokenAcknowledgement: true,
    });
    const v = transferVerdict(r, none);
    expect(v.tone).toBe("caution");
    expect(v.title).toBe("Check 3 things before you approve");
    expect(v.items[0]).toBe("Recipient is not in your address book.");
  });

  it("an expired card shows the stored reason (e.g. a reload) instead of a generic one", () => {
    const reason = "This proposal is from before the page was reloaded. Ask the assistant again to get a new one.";
    const reloaded = transferVerdict(review({ state: "expired", error: { code: "PROPOSAL_EXPIRED", message: reason } } as Partial<TransferReview>), none);
    expect(reloaded).toMatchObject({ title: "Expired", body: "Nothing was sent.", items: [reason] });
    expect(transferVerdict(review({ state: "expired" } as Partial<TransferReview>), none)).toMatchObject({
      body: "It was not approved in time, so nothing was sent. Ask the assistant to propose it again.",
      items: [],
    });
  });

  it("shows where the transfer stands, and where it stopped", () => {
    const statuses = (state: TransferReview["state"]) => transferSteps(review({ state })).map((s) => s.status);
    expect(statuses("awaiting_user_approval")).toEqual(["done", "current", "todo", "todo"]);
    expect(statuses("submitted")).toEqual(["done", "done", "done", "current"]);
    expect(statuses("confirmed")).toEqual(["done", "done", "done", "done"]);
    expect(statuses("rejected_by_checks")).toEqual(["failed", "todo", "todo", "todo"]);
    expect(statuses("rejected_by_user")).toEqual(["done", "done", "failed", "todo"]);
  });
});

describe("values from pasted text", () => {
  const pasted = (field: "recipient" | "amount" | "pay" | "receive") =>
    ({ field, sources: [{ kind: "pasted", turnId: "t1" }], decision: "confirm", label: "From text you pasted into the chat. You did not type it." }) as const;
  const typed = { field: "amount", sources: [{ kind: "user", turnId: "t1", quote: "pay 0.1" }], decision: "ok", label: "You typed it" } as const;

  it("names the pasted recipient, the pasted amount, or both", () => {
    expect(pastedWarning({ provenance: [pasted("recipient"), typed] })).toMatch(/^The recipient comes from text you pasted/);
    expect(pastedWarning({ provenance: [{ ...typed, field: "recipient" }, pasted("amount")] })).toMatch(/^The amount comes from text you pasted/);
    expect(pastedWarning({ provenance: [pasted("recipient"), pasted("amount")] })).toMatch(/^The recipient and the amount come from text you pasted.*Check them/);
    expect(pastedWarning({ provenance: [typed] })).toBeNull();
    // A swap's assets, as a transfer's recipient.
    expect(pastedWarning({ provenance: [pasted("pay"), pasted("receive"), typed] })).toMatch(/^The tokens come from text you pasted.*Check them/);
    expect(pastedWarning({ provenance: [pasted("receive"), pasted("amount")] })).toMatch(/^The amount and the token bought come from text you pasted/);
    expect(pastedWarning({ provenance: [pasted("pay"), typed] })).toMatch(/^The token paid comes from text you pasted.*Check it/);
  });

  it("says when the request itself was pasted, with no tick to give: the warning is the check", () => {
    const r = review({ provenance: [pasted("recipient"), pasted("amount")], pastedRequest: "Please send 0.05 ETH to 0x…", requiredConfirmations: [] });
    const v = transferVerdict(r, none);
    expect(v.tone).toBe("caution");
    expect(v.items).toEqual([expect.stringMatching(/^You pasted this request; you did not type it\. The recipient and the amount come from that pasted text/)]);
  });
});

describe("failure verdicts say what happened and what to do", () => {
  const swap = { mode: "exact_input", amountIn: "0.1", minAmountOut: "290" } as unknown as NonNullable<TransferReview["swap"]>;

  it("names a blocked swap as a swap, not a transfer", () => {
    const v = transferVerdict(review({ state: "rejected_by_checks", swap, checks: [] }), none);
    expect(v.title).toBe("ETHPS blocked this swap");
    expect(v.body).toMatch(/Each reason below says what to do/);
  });

  it("explains an on-chain failure by kind, with the next step", () => {
    expect(transferVerdict(review({ state: "reverted", swap }), none).body).toMatch(/Nothing was swapped.*propose the swap again/);
    expect(transferVerdict(review({ state: "reverted" }), none).body).toMatch(/Nothing was transferred.*Check the recipient's address/);
  });

  it("lists the reasons of a stopped transfer under its message", () => {
    const r = review({
      state: "invalidated",
      error: { code: "REVALIDATION_FAILED", message: "The last check before sending failed.", details: ["Switch networks in MetaMask, then ask again."] },
    });
    expect(transferVerdict(r, none).items).toEqual(["The last check before sending failed.", "Switch networks in MetaMask, then ask again."]);
  });

  it("says how to recover from an expired or rejected proposal", () => {
    expect(transferVerdict(review({ state: "expired" }), none).body).toMatch(/propose it again/);
    expect(transferVerdict(review({ state: "rejected_by_user" }), none).body).toMatch(/propose it again/);
  });
});

