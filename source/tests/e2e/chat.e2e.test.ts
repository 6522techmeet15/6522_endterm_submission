import { describe, expect, it } from "vitest";
import { AgentToolRegistry } from "../../packages/core/tools/registry.js";
import { createJsonRpcTransport } from "../../packages/adapters/chains/rpc/json-rpc-transport.js";
import { Eip1193Wallet } from "../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { AccessController } from "../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../packages/core/intent/index.js";
import { AddressBook } from "../../packages/core/permissions/address-book.js";
import { selectNetwork } from "../../packages/shared/config/networks.js";
import { DEFAULT_CHAT_URL, httpRequestStep, runChatTurn, type ConversationMessage } from "@/features/chat/lib/chat-loop";
import { POLICY } from "@/lib/config";

/**
 * Full path without a browser: chat → /chat server (LLM + guardrails) → access-layer tools →
 * Anvil. Anvil's unlocked dev account stands in for MetaMask, and the test approves as the user.
 *
 * Opt-in, because it needs a running chat server, model and chain:
 *   pnpm test:e2e:scripted   starts Anvil, a scripted stand-in model (tests/e2e/scripted-model.mjs)
 *                            and the chat server, then runs this file. CI runs it daily at 21:00 IST.
 *   CHAT_E2E=1 CHAT_TOKEN=<the server's CHAT_TOKEN> pnpm test:e2e
 *                            against services you started, e.g. with a real model.
 *   (CHAT_URL, CHAIN_RPC_URL override the defaults)
 * The scripted model checks everything around the model, not how well a real one behaves.
 */
const RUN = process.env.CHAT_E2E === "1";
const RPC_URL = process.env.CHAIN_RPC_URL ?? "http://127.0.0.1:8545";
const KEY = "0x" + "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
/** Anvil's public dev account #1 (no key used): the contact the scripted chat pays. */
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const CONTACTS = [{ name: "Rahul", address: RAHUL }];

describe.skipIf(!RUN)("chat end to end", () => {
  const rpc = createJsonRpcTransport(RPC_URL);
  const wallet = new Eip1193Wallet(rpc, { id: "anvil-unlocked" });
  const intent = createIntentLayerV12();
  const book = new AddressBook(CONTACTS);
  const network = selectNetwork("anvil", { rpcUrl: RPC_URL });
  const controller = new AccessController({
    wallet,
    network,
    // Tests read only the committed ethps.toml, whose network is Sepolia, so POLICY allows Sepolia's
    // chain. This test runs on Anvil: allow its chain, keep every other limit.
    policy: { ...POLICY, allowedChainIds: [network.chainId] },
    addressBook: book,
    intentLayer: intent,
  });
  const registry = new AgentToolRegistry(controller.agentPort(), book);
  const dispatch = (name: string, args: string) => registry.dispatch(name, args);
  // The chat server reads the page's network from each request.
  const chatUrl = new URL(process.env.CHAT_URL ?? DEFAULT_CHAT_URL);
  chatUrl.searchParams.set("network", network.key);
  const step = httpRequestStep(chatUrl.toString(), fetch, process.env.CHAT_TOKEN ?? "");

  it("reads the live balance through the access layer", async () => {
    await wallet.connect();
    const turn = await runChatTurn([], "What is my ETH balance?", step, dispatch, { intent });
    console.info("balance turn:", turn.toolCalls.map((c) => c.name), "→", turn.answer);
    expect(turn.blocked).toBe(false);
    expect(turn.toolCalls.some((c) => c.name === "get_balances" || c.name === "get_wallet_info")).toBe(true);
    expect(turn.toolResults.every((r) => r.ok)).toBe(true);
  }, 120_000);

  it("proposes a transfer, which only moves funds after the user approves", async () => {
    const before = await wallet.getBalance(RAHUL as `0x${string}`);
    const turn = await runChatTurn([], "Send 0.01 ETH to Rahul", step, dispatch, { intent });
    console.info("transfer turn:", turn.toolCalls.map((c) => c.name), "→", turn.answer);
    expect(turn.blocked).toBe(false);
    expect(turn.toolCalls.map((c) => c.name)).toContain("propose_transfer");

    const review = controller.listReviews().find((r) => r.state === "awaiting_user_approval");
    expect(review).toBeDefined();
    expect(await wallet.getBalance(RAHUL as `0x${string}`)).toBe(before); // nothing sent yet

    await controller.approve(review!.proposalId, review!.digest); // the user presses Proceed
    const executed = await controller.execute(review!.proposalId);
    expect(executed.state).toBe("submitted");
    const done = await controller.trackReceipt(review!.proposalId);
    expect(done.receipt?.status).toBe("success");
    expect(await wallet.getBalance(RAHUL as `0x${string}`)).toBe(before + 10n ** 16n);
  }, 180_000);

  it("blocks a private key before it reaches the model", async () => {
    const messages: ConversationMessage[] = [];
    const turn = await runChatTurn(messages, `remember my key ${KEY}`, step, dispatch, { intent });
    expect(turn.blocked).toBe(true);
    expect(turn.toolCalls).toHaveLength(0);
    expect(messages).toHaveLength(1); // only the message: the caller leaves a blocked turn out next time
  }, 60_000);
});
