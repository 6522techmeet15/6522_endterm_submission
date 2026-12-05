import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";
import { modelView } from "../../../packages/core/tools/model-view.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

async function setup(message: string) {
  const sender = "0x0000000000000000000000000000000000000a11";
  const provider = new MockEip1193Provider({ account: sender, balances: { [sender]: 10n ** 19n } });
  const book = new AddressBook([{ name: "Rahul", address: RAHUL }]);
  const intent = createIntentLayerV12();
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider), network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true }, addressBook: book, intentLayer: intent,
  });
  const registry = new AgentToolRegistry(controller.agentPort(), book);
  intent.observeUserMessage("t1", message, undefined);
  return (name: string, args: object) => registry.dispatch(name, JSON.stringify(args));
}

const size = (v: unknown) => JSON.stringify(v).length;

describe("modelView", () => {
  it("gives the model a proposal's outcome, recipient and amount, without the review's own records", async () => {
    const run = await setup("send 0.05 ETH to Rahul");
    const full = await run("propose_transfer", { recipient: "Rahul", amountEth: "0.05" });
    const short = modelView("propose_transfer", full) as { ok: true; result: { status: string; message: string; review: Record<string, unknown> } };
    expect(short.result.status).toBe("awaiting_user_approval");
    expect(short.result.message).toBeTruthy();
    // Kept by name: the chat server hides amounts and addresses by key, and the reply check needs the address.
    expect(short.result.review).toMatchObject({ recipient: RAHUL, recipientName: "Rahul", amountEth: "0.05" });
    expect(short.result.review.proposalId).toEqual(expect.any(String)); // revoke_proposal needs it
    for (const gone of ["provenance", "history", "digest", "sender", "amountWei", "estimatedFeeWei", "checks"]) expect(short.result.review).not.toHaveProperty(gone);
    expect(short.result.review.passedChecks).toBeGreaterThan(10);
    expect(size(short)).toBeLessThan(size(full) / 4);
  });

  it("keeps every check that did not pass, with its message", async () => {
    const run = await setup("send 5 ETH to Rahul");
    const full = await run("check_transfer", { recipient: "Rahul", amountEth: "5" });
    const short = modelView("check_transfer", full) as { ok: true; result: { checks?: { status: string; message: string }[] } };
    const failed = ((full as { ok: true; result: { checks: { status: string }[] } }).result.checks).filter((c) => c.status === "fail" || c.status === "warn");
    expect(failed.length).toBeGreaterThan(0);
    expect(short.result.checks).toEqual(failed);
  });

  it("drops a balance in wei next to its decimal form", async () => {
    const run = await setup("balance?");
    const short = modelView("get_balances", await run("get_balances", {})) as { ok: true; result: { eth: Record<string, unknown> } };
    expect(short.result.eth).toEqual({ balance: "10.0" });
  });

  it("leaves out call data, raw twins, the user's quoted words and warnings said twice", () => {
    const warn = "Recipient is not in your address book.";
    const result = {
      ok: true as const,
      result: {
        preview: { from: "0xa11", to: "0xe1", data: "0x5ae401dc" + "0".repeat(600), gasLimit: "26250", valueEth: "0.1" },
        swap: { amountInRaw: "100000000000000000", amountIn: "0.1", minAmountOutRaw: "298500000", minAmountOut: "298.5" },
        review: {
          proposalId: "p1", digest: "sha256:x", asked: "send 0.1 to Rahul", requiredConfirmations: [{ field: "recipient", prompt: "ticked" }],
          checks: [{ id: "recipient_known", status: "warn", message: warn }, { id: "amount_positive", status: "fail", message: "Amount is zero." }],
          warnings: [warn],
        },
      },
    };
    expect(modelView("check_swap", result)).toEqual({
      ok: true,
      result: {
        preview: { to: "0xe1", valueEth: "0.1" },
        swap: { amountIn: "0.1", minAmountOut: "298.5" },
        review: { proposalId: "p1", checks: [{ id: "amount_positive", status: "fail", message: "Amount is zero." }], passedChecks: 0, warnings: [warn] },
      },
    });
  });

  it("shortens a group's checks the same way", () => {
    const group = {
      ok: true as const,
      result: { status: "awaiting_user_approval", groupId: "g1", memberIds: ["a", "b"], canProceed: true, checks: [{ id: "x", status: "pass", message: "ok" }], message: "One card." },
    };
    expect(modelView("propose_group", group)).toEqual({ ok: true, result: { status: "awaiting_user_approval", groupId: "g1", memberIds: ["a", "b"], passedChecks: 1, message: "One card." } });
  });

  it("passes errors and documents on whole", () => {
    const error = { ok: false as const, error: { code: "INVALID_ARGUMENTS" as const, message: "time: a date as YYYY-MM-DD", details: ["x"] } };
    expect(modelView("propose_transfer", error)).toBe(error);
    const document = { ok: true as const, result: { checks: [{ id: "a", status: "pass", message: "m" }], amountWei: "1", amount: "1" } };
    expect(modelView("read_document", document)).toBe(document);
  });
});
