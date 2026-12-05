import { describe, expect, it, vi } from "vitest";
import { ChatModel } from "@/features/chat/lib/chat-model";
import { mcpDispatcher } from "@/features/mcp-bridge/lib/mcp-mode";
import { RAHUL } from "../../../fixtures";
import { testServices } from "../../../test-utils";

describe("mcpDispatcher", () => {
  it("answers NO_PROVIDER until the page's wallet and tools have started", async () => {
    const { services } = await testServices();
    const dispatch = mcpDispatcher(services, new ChatModel(services), () => {});
    expect(await dispatch("get_wallet_info", "{}")).toMatchObject({ ok: false, error: { code: "NO_PROVIDER" } });
  });

  it("runs Claude's tool calls with this page's registry and calls for attention when a card opens", async () => {
    const { services } = await testServices();
    await services.contacts.save([{ name: "Rahul", address: RAHUL } as never]);
    const onProposal = vi.fn();
    const dispatch = mcpDispatcher(services, new ChatModel(services), onProposal);
    await services.start();
    expect(await dispatch("get_wallet_info", "{}")).toMatchObject({ ok: true });
    expect(onProposal).not.toHaveBeenCalled();
    services.intentLayer.observeUserMessage("t1", "send 0.01 ETH to Rahul");
    const result = await dispatch("propose_transfer", JSON.stringify({ recipient: "Rahul", amountEth: "0.01" }));
    expect(result.ok).toBe(true);
    expect(onProposal).toHaveBeenCalledOnce();
    expect(services.core.controller!.listReviews()).toHaveLength(1);
  });
});
