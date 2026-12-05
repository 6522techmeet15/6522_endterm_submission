import { afterEach, describe, expect, it, vi } from "vitest";
import { cardStatus } from "@/features/chat/lib/cards";
import { ChatModel } from "@/features/chat/lib/chat-model";
import { Approvals } from "@/features/transfers/lib/approvals";
import { NETWORK } from "@/lib/config";
import { MockEip1193Provider } from "../../../../../helpers/mock-eip1193.js";
import { RAHUL } from "../../../fixtures";
import { answer, chatServer, testServices, toolCall } from "../../../test-utils";

/** A chat that proposed 0.01 ETH to Rahul, and its approval window. `more`: steps for later messages. */
async function proposed(more: unknown[] = []) {
  // A balance read beside the proposal keeps the turn going after its card (a card alone ends it, closesTurn), so the
  // window can be checked while the model still answers.
  const propose = toolCall("propose_transfer", { recipient: "Rahul", amountEth: "0.01" });
  const read = { type: "tool_call", id: "c-read", name: "get_balances", arguments: "{}" };
  const server = chatServer([{ ...propose, decision: { ...propose.decision, tool_calls: [...propose.decision.tool_calls, read] } }, answer("Prepared it."), ...more]);
  // What the window showed while the model wrote its answer (the proposal exists, the turn has not ended).
  const duringTurn: unknown[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    if (new URL(String(url)).pathname === "/chat" && server.requests.length === 1) duringTurn.push(approvals.current());
    return server.fetchImpl(url, init);
  }) as typeof fetch;
  const { services } = await testServices(undefined, fetchImpl);
  await services.contacts.save([{ name: "Rahul", address: RAHUL } as never]);
  const chat = new ChatModel(services);
  const approvals = new Approvals(services, chat);
  await services.start();
  const turn = chat.send("send 0.01 ETH to Rahul");
  return { services, chat, approvals, turn, duringTurn, server };
}
const said = (chat: ChatModel) => chat.items.flatMap((i) => (i.kind === "ethps" || i.kind === "assistant" ? [i.text] : []));

afterEach(() => vi.useRealTimers());

describe("Approvals", () => {
  it("changing wallets stops every waiting card: nothing made for the old wallet can be approved in the new one", async () => {
    const { services, approvals, turn } = await proposed();
    await turn;
    const id = approvals.current()!.item.key;
    // What WalletConnection does when the user picks another wallet: the one provider now points at it.
    const other = new MockEip1193Provider({ account: "0x0000000000000000000000000000000000000b22", chainId: NETWORK.chainId });
    await services.wallet.provider.use(other);
    const review = services.core.controller!.getReview(id);
    expect(review.state).toBe("invalidated");
    expect(review.error?.message).toMatch(/^The wallet or its account changed after this was checked, so it was stopped and nothing was sent/);
    expect(approvals.current()).toBeNull();
    expect(other.sent).toHaveLength(0);
  });

  it("shows a waiting transfer only once the reply has finished; Later puts it away until Review", async () => {
    const { approvals, turn, duringTurn } = await proposed();
    await turn;
    expect(duringTurn).toEqual([null]);
    const current = approvals.current();
    expect(current?.item.kind).toBe("single");
    const id = current!.item.key;
    approvals.later();
    expect(approvals.current()).toBeNull();
    expect(approvals.review(id)).toBe(true);
    expect(approvals.current()?.item.key).toBe(id);
    expect(approvals.review("not-waiting")).toBe(false);
  });

  it("Review opens a waiting card while a later reply runs, with Approve off until it ends; nothing opens by itself then", async () => {
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    const { approvals, turn, chat, server } = await proposed();
    await turn;
    const id = approvals.current()!.item.key;
    approvals.later();
    server.steps.push(answer("Hello."));
    const fetchImpl = server.fetchImpl;
    Object.assign(server, { fetchImpl: async (url: string, init?: RequestInit) => (new URL(String(url)).pathname === "/chat" ? (await slow, fetchImpl(url, init)) : fetchImpl(url, init)) });
    const second = chat.send("hello");
    await vi.waitFor(() => expect(chat.turnInProgress).toBe(true));
    expect(approvals.current()).toBeNull(); // put away with Later: it waits for Review
    expect(approvals.review(id)).toBe(true);
    const shown = approvals.current()!.item;
    expect(shown.key).toBe(id);
    if (shown.kind !== "single") throw new Error("expected a single transfer");
    expect(approvals.cardContext(shown.review).turnInProgress).toBe(true);
    release();
    await second;
    expect(approvals.current()?.item.key).toBe(id);
  });

  it("a card waiting in another chat does not open here; its own chat's Review still opens it", async () => {
    const { approvals, turn, chat } = await proposed();
    await turn;
    const id = approvals.current()!.item.key;
    // While MetaMask has this card it leaves the deck; meanwhile the user goes to another chat.
    approvals.busy = id;
    expect(approvals.current()).toBeNull();
    chat.newChat();
    approvals.busy = null;
    expect(approvals.current()).toBeNull();
    expect(approvals.review(id)).toBe(true);
    expect(approvals.current()?.item.key).toBe(id);
  });

  it("a digest other than the one on screen stops the transfer for good: nothing is sent", async () => {
    const { approvals, turn, chat, services } = await proposed();
    await turn;
    const id = approvals.current()!.item.key;
    await approvals.proceed(id, "sha256:not-what-was-shown");
    expect(services.core.controller!.getReview(id).state).toBe("invalidated");
    expect(said(chat).at(-1)).toMatch(/no longer matches the card you looked at/);
  });

  it("Approve sends exactly the digest on screen; the chat then says what happened", async () => {
    const { approvals, turn, chat, services } = await proposed();
    await turn;
    const item = approvals.current()!.item;
    if (item.kind !== "single") throw new Error("expected a single transfer");
    const { proposalId, digest } = item.review;
    await approvals.proceed(proposalId, digest);
    expect(["submitted", "confirmed"]).toContain(services.core.controller!.getReview(proposalId).state);
    const card = chat.items.find((i) => i.kind === "card");
    if (card?.kind !== "card") throw new Error("expected the transfer's card");
    expect(["Sent. Waiting for the network to confirm it.", "Confirmed."]).toContain((cardStatus(card.entry, services.core) as { line: string }).line);
    expect(approvals.busy).toBeNull();
    expect(approvals.current()).toBeNull();
  });
});

describe("Approvals: limit-order cards", () => {
  /** A chat whose assistant proposed a limit order; the controller's records are stubbed (no Uniswap or CoW here). */
  async function limitProposed() {
    const server = chatServer([toolCall("propose_limit_order", { sellToken: "ETH", buyToken: "USDC", sellAmount: "0.01", limitPrice: "3000" }), answer("Created.")]);
    const { services } = await testServices(undefined, server.fetchImpl);
    const chat = new ChatModel(services);
    const approvals = new Approvals(services, chat);
    await services.start();
    const record = {
      id: "lo_1", kind: "limit_order", state: "awaiting_user_approval",
      sell: { symbol: "WETH", decimals: 18, fromEth: true }, buy: { symbol: "USDC", decimals: 6, fromEth: false },
      sellAmountRaw: "10000000000000000", buyAmountRaw: "30000000", steps: [],
    };
    const limits = services.core.limits! as unknown as Record<string, unknown>;
    limits.list = () => [record];
    limits.waiting = () => (record.state === "awaiting_user_approval" ? [record] : []);
    limits.proposeLimitOrder = async () => ({ status: "awaiting_user_approval", proposalId: "lo_1", summary: {}, message: "card" });
    await chat.send("sell 0.01 ETH for USDC at 3000");
    return { chat, approvals, record };
  }

  it("open in the approval window like a transfer, with a Review notice in the chat", async () => {
    const { chat, approvals } = await limitProposed();
    expect(approvals.current()?.item).toMatchObject({ kind: "limit", key: "lo_1" });
    const card = chat.items.find((i) => i.kind === "card");
    expect(card).toMatchObject({ entry: { card: "limit", ref: "lo_1", text: expect.stringMatching(/^prepared a limit order to sell 0\.01 \S+ for at least 30 USDC\.$/) } });
    approvals.later();
    expect(approvals.current()).toBeNull();
    expect(approvals.review("lo_1")).toBe(true);
    expect(approvals.current()?.item.key).toBe("lo_1");
  });

  it("step aside while the card's steps run in MetaMask", async () => {
    const { approvals, record } = await limitProposed();
    record.state = "running";
    expect(approvals.current()).toBeNull();
  });
});
