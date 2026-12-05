import { afterEach, describe, expect, it, vi } from "vitest";
import { Automations, UPGRADE } from "@/features/automations/lib/automations";
import { ChatModel } from "@/features/chat/lib/chat-model";
import { Approvals } from "@/features/transfers/lib/approvals";
import { testServices } from "../../../test-utils";

const ACCOUNT = "0x0000000000000000000000000000000000000a11";

/** The page's automations over a MetaMask whose plain account can be upgraded (wallet_sendCalls, atomic "ready"). */
async function setup(batchBehaviour: "approve" | "reject" | "pending") {
  const { services, metamask } = await testServices(ACCOUNT);
  await services.start();
  metamask.atomicStatus = "ready";
  metamask.batchBehaviour = batchBehaviour;
  const chat = new ChatModel(services);
  const approvals = new Approvals(services, chat);
  const automations = new Automations(services, chat, approvals);
  let walletReads = 0;
  services.wallet.changes.subscribe(() => walletReads++);
  const upgradeRequest = () => automations.service!.requests().find((r) => r.feature === "smart_account_upgrade");
  return { metamask, approvals, automations, upgradeRequest, walletReads: () => walletReads };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Automations.upgrade: the smart-account upgrade in one click (#366)", () => {
  it("opens MetaMask's own screen at once, with no card in the approval window, and starts no second upgrade meanwhile", async () => {
    const { metamask, approvals, automations, upgradeRequest } = await setup("pending");
    let offered = false;
    approvals.changes.subscribe(() => (offered ||= approvals.items().some((i) => i.kind === "wallet")));
    automations.changes.subscribe(() => (offered ||= approvals.items().some((i) => i.kind === "wallet")));
    await automations.upgrade();
    expect(offered).toBe(false);
    expect(metamask.sentBatches).toHaveLength(1);
    expect(upgradeRequest()?.state).toBe("in_wallet");
    expect(automations.upgrading).toBe("confirming");
    await automations.upgrade();
    expect(metamask.sentBatches).toHaveLength(1);
  });

  it("once the network confirmed it and the account reads as a smart account, the wallet is read again and nothing is upgrading", async () => {
    const { automations, upgradeRequest, walletReads } = await setup("approve");
    await automations.upgrade();
    const before = walletReads();
    await automations.check(upgradeRequest()!.requestId);
    expect(upgradeRequest()?.state).toBe("done");
    await vi.waitFor(() => expect(automations.upgrading).toBeNull());
    expect(walletReads()).toBeGreaterThan(before);
    expect(automations.errors.get(UPGRADE)).toBeUndefined();
  });

  it("stays upgrading while MetaMask says done but the account does not read as a smart account yet", async () => {
    const { metamask, automations, upgradeRequest } = await setup("approve");
    await automations.upgrade();
    const smart = metamask.code.get(ACCOUNT)!;
    metamask.code.set(ACCOUNT, "0x"); // the node has not caught up yet
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await automations.check(upgradeRequest()!.requestId);
    await vi.advanceTimersByTimeAsync(0);
    expect(automations.upgrading).toBe("confirming");
    metamask.code.set(ACCOUNT, smart);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(automations.upgrading).toBeNull();
    expect(automations.errors.get(UPGRADE)).toBeUndefined();
  });

  it("rejected in MetaMask: says so, reads the account again, and the next click asks MetaMask again", async () => {
    const { metamask, automations, walletReads } = await setup("reject");
    await automations.upgrade();
    expect(automations.upgrading).toBeNull();
    expect(automations.errors.get(UPGRADE)).toBeTruthy();
    expect(walletReads()).toBeGreaterThan(0);
    await automations.upgrade();
    expect(metamask.sentBatches).toHaveLength(2);
  });
});
