import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../../../../../tests/helpers/mock-eip1193.js";
import { AgentToolRegistry, type ToolResult } from "../../../../../../packages/core/tools/registry.js";
import { AccessController } from "../../../../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../../../../packages/core/intent/index.js";
import { AddressBook } from "../../../../../../packages/core/permissions/address-book.js";
import { NETWORKS } from "../../../../../../packages/shared/config/networks.js";
import { fetchPrivateConnection, PRIVATE_WINDOW_KEY, takePrivateWindow, PRIVATE_CONNECTION_DOWN, PRIVATE_CONNECTION_UNREACHABLE, PrivateConnectionError } from "@/features/chat/lib/chat-loop";
import { CHAT_SERVER_UNREACHABLE, CHAT_TOKEN_HEADER, fetchDebugMode, fetchModelRoute, fetchZkapiClient, modelRouteNote, zkapiClientNote, httpRequestStep, ModelUnavailableError, runChatTurn, withFirstToolCall, type ChatStep, type ConversationMessage, type RequestStep, type ServerEvent, type TraceEvent, type TurnEvent, createdProposalIds, closesTurn, LOCAL_FALLBACK_NOTE, TURN_STOPPED, TurnStoppedError, sentAtOf, moreRequests, type ToolChoice } from "@/features/chat/lib/chat-loop";

const call = { type: "tool_call" as const, id: "c1", name: "get_balances", arguments: "{}" };
const final = (content: string, extra: Partial<ChatStep> = {}): ChatStep => ({
  decision: { action: "final_response", tool_calls: [], content }, blocked: false, text: content, server_text: false, ...extra,
});

function scripted(steps: ChatStep[]): RequestStep & { choices: string[] } {
  const choices: string[] = [];
  const fn = (async (_m: ConversationMessage[], choice: ToolChoice) => {
    choices.push(choice);
    return steps.shift()!;
  }) as RequestStep & { choices: string[] };
  fn.choices = choices;
  return fn;
}

describe("runChatTurn", () => {
  it("runs one tool round through dispatch, then asks for an answer offering only proposals and questions", async () => {
    const step = scripted([
      { decision: { action: "tool_call", tool_calls: [call] }, blocked: false, text: "", server_text: false },
      final("You have 1 ETH."),
    ]);
    const messages: ConversationMessage[] = [];
    const turn = await runChatTurn(messages, "balance?", step, async () => ({ ok: true, result: { balanceEth: "1" } }), { maxToolRounds: 1 });
    expect(step.choices).toEqual(["auto", "finish"]);
    expect(turn.answer).toBe("You have 1 ETH.");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
  });

  it("ends the turn with no answer when the chat server asks about a saved contact's name first", async () => {
    const collision = { contact: "Rent 500", choices: [] };
    const step = scripted([final("", { collision }), final("unused")]);
    const messages: ConversationMessage[] = [];
    const turn = await runChatTurn(messages, "pay rent 500 eth", step, async () => ({ ok: true, result: {} }));
    expect(turn.collision).toEqual(collision);
    expect(turn.answer).toBe("");
    // The message stays for the answer that follows; no assistant message is added.
    expect(messages.map((m) => m.role)).toEqual(["user"]);
    expect(step.choices).toEqual(["auto"]);
  });

  it("runs at most 10 tool calls from one model reply by default; the rest get an error result and are not run", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...call, id: `c${i}`, name: "propose_swap" }));
    const step = scripted([{ decision: { action: "tool_call", tool_calls: many }, blocked: false, text: "", server_text: false }, final("done")]);
    let dispatched = 0;
    const messages: ConversationMessage[] = [];
    await runChatTurn(messages, "swap", step, async () => (dispatched++, { ok: true, result: {} }), { maxToolRounds: 1 });
    expect(dispatched).toBe(10);
    const results = messages.find((m) => m.role === "tool")!.parts as { tool_call_id: string; is_error: boolean }[];
    expect(results).toHaveLength(20); // one result per call id, as model APIs require
    expect(results.filter((r) => r.is_error).map((r) => r.tool_call_id)).toEqual(many.slice(10).map((c) => c.id));
  });

  it("uses the per-round limit it is given", async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ ...call, id: `c${i}` }));
    const step = scripted([{ decision: { action: "tool_call", tool_calls: many }, blocked: false, text: "", server_text: false }, final("done")]);
    let dispatched = 0;
    await runChatTurn([], "balance?", step, async () => (dispatched++, { ok: true, result: {} }), { maxToolRounds: 1, maxToolCallsPerRound: 3 });
    expect(dispatched).toBe(3);
  });

  it("allows 4 tool rounds by default, then offers only proposals and questions", async () => {
    const round = (i: number): ChatStep => ({ decision: { action: "tool_call", tool_calls: [{ ...call, id: `c${i}` }] }, blocked: false, text: "", server_text: false });
    const step = scripted([round(1), round(2), round(3), round(4), final("done")]);
    const turn = await runChatTurn([], "balance?", step, async () => ({ ok: true, result: {} }));
    expect(step.choices).toEqual(["auto", "auto", "auto", "auto", "finish"]);
    expect(turn.answer).toBe("done");
  });

  // #554: a small model that read the request right but spent its rounds on look-ups wrote its proposal as text once
  // tools were off, and a repair call then claimed a card that never existed.
  it("keeps the turn open, and says so, while the user's message has payments without a card (#554)", async () => {
    // "0.001 ETH to Asha and 0.002 ETH to Ben": after Asha's card the intent layer still has Ben's request open.
    const proposal = (id: string): ChatStep => ({ decision: { action: "tool_call", tool_calls: [{ ...call, id, name: "propose_transfer" }] }, blocked: false, text: "", server_text: false });
    const intent = { observeUserMessage: () => {}, observeToolResult: () => {}, forgetTurn: () => {}, requestsIn: () => 2 };
    let n = 0;
    const dispatch = async () => ({ ok: true as const, result: { status: "awaiting_user_approval", proposalId: `prop-${++n}` } });
    const step = scripted([proposal("a"), proposal("b"), final("unused")]);
    const messages: ConversationMessage[] = [];
    const turn = await runChatTurn(messages, "send 0.001 eth to asha and 0.002 eth to ben", step, dispatch, { intent });
    expect(turn.proposalIds).toEqual(["prop-1", "prop-2"]);
    expect(step.choices).toEqual(["auto", "auto"]); // the second card closed the turn: nothing was left
    const firstResult = messages.flatMap((m) => m.parts).find((p) => p.type === "tool_result") as { content: string };
    expect(JSON.parse(firstResult.content).next).toBe(moreRequests(1));
  });

  it("on the finishing round a proposal still makes its card and ends the turn; otherwise tools go off for the answer", async () => {
    const round = (i: number): ChatStep => ({ decision: { action: "tool_call", tool_calls: [{ ...call, id: `c${i}` }] }, blocked: false, text: "", server_text: false });
    const proposal: ChatStep = { decision: { action: "tool_call", tool_calls: [{ ...call, id: "p", name: "propose_transfer" }] }, blocked: false, text: "", server_text: false };
    const waiting = { ok: true as const, result: { status: "awaiting_user_approval", proposalId: "prop-1" } };
    const dispatch = async (name: string) => (name === "propose_transfer" ? waiting : { ok: true as const, result: {} });

    const finished = scripted([round(1), round(2), round(3), round(4), proposal, final("unused")]);
    const turn = await runChatTurn([], "send 0.001 eth to ben", finished, dispatch);
    expect(finished.choices).toEqual(["auto", "auto", "auto", "auto", "finish"]);
    expect(turn.toolCalls.map((c) => c.name)).toContain("propose_transfer");
    expect(turn.proposalIds).toEqual(["prop-1"]);

    // A proposal that comes back with a question is not the end: one more request, without tools, answers.
    const asked = { ok: true as const, result: { status: "needs_clarification", questions: ["Which Ben?"] } };
    const unfinished = scripted([round(1), round(2), round(3), round(4), proposal, final("Which Ben do you mean?")]);
    const turn2 = await runChatTurn([], "send 0.001 eth to ben", unfinished, async (name) => (name === "propose_transfer" ? asked : { ok: true as const, result: {} }));
    expect(unfinished.choices).toEqual(["auto", "auto", "auto", "auto", "finish", "none"]);
    expect(turn2.answer).toBe("Which Ben do you mean?");
  });

  it("allows a second tool round and offers only proposals and questions on the last request", async () => {
    const step = scripted([
      { decision: { action: "tool_call", tool_calls: [{ ...call, name: "resolve_recipient" }] }, blocked: false, text: "", server_text: false },
      { decision: { action: "tool_call", tool_calls: [{ ...call, id: "c2", name: "propose_transfer" }] }, blocked: false, text: "", server_text: false },
      final("Proposed."),
    ]);
    const turn = await runChatTurn([], "send", step, async () => ({ ok: true, result: {} }), { maxToolRounds: 2 });
    expect(step.choices).toEqual(["auto", "auto", "finish"]);
    expect(turn.toolCalls.map((c) => c.name)).toEqual(["resolve_recipient", "propose_transfer"]);
    expect(turn.answer).toBe("Proposed.");
  });

  it("marks a turn the local model answered for a failed zkAPI client, and only that turn", async () => {
    const fellBack = await runChatTurn([], "hi", scripted([final("from the local model", { fallback: "local" })]), null);
    expect(fellBack.usedLocalModel).toBe(true);
    const normal = await runChatTurn([], "hi", scripted([final("from OpenRouter")]), null);
    expect(normal.usedLocalModel).toBeUndefined();
    expect(LOCAL_FALLBACK_NOTE).toMatch(/zkapi-clientd is running/);
  });

  it("reports a blocked turn as blocked; its answer never joins the conversation", async () => {
    const messages: ConversationMessage[] = [{ role: "user", parts: [{ type: "text", text: "earlier" }] }];
    const recorded: TurnEvent[] = [];
    const turn = await runChatTurn(
      messages, "bad", scripted([final("Request blocked", { blocked: true })]), null, { record: (e) => recorded.push(e) },
    );
    expect(turn.blocked).toBe(true);
    expect(messages.map((m) => m.role)).toEqual(["user", "user"]); // the caller leaves it out next time
    expect(recorded).toEqual([{ kind: "user", text: "bad" }]);
  });

  it("reports each part as it joins the conversation: the message, the calls with the step, each result, the answer", async () => {
    const step = { decision: { action: "tool_call" as const, tool_calls: [call] }, blocked: false, text: "Checking.", server_text: false, reasoning: "need the balance" };
    const recorded: TurnEvent[] = [];
    await runChatTurn([], "balance?", scripted([step, final("You have 1 ETH.")]), async () => ({ ok: true, result: { balanceEth: 1n } }), { maxToolRounds: 1, record: (e) => recorded.push(e) });
    expect(recorded).toEqual([
      { kind: "user", text: "balance?" },
      { kind: "calls", calls: [call], by: "model", step },
      { kind: "result", callId: "c1", ok: true, result: { ok: true, result: { balanceEth: "1" } }, forModel: { ok: true, result: { balanceEth: "1" } } },
      { kind: "answer", text: "You have 1 ETH.", by: "model", step: expect.objectContaining({ text: "You have 1 ETH." }) },
    ]);
  });

  it("reports the page's own calls as the page's", async () => {
    const recorded: TurnEvent[] = [];
    const step = withFirstToolCall(scripted([final("Done.")]), "get_balances", {});
    await runChatTurn([], "x", step, async () => ({ ok: true, result: {} }), { record: (e) => recorded.push(e) });
    expect(recorded.find((e) => e.kind === "calls")).toMatchObject({ by: "page" });
  });

  it("feeds the intent layer: the user's message first, then each tool result; a blocked turn is forgotten", async () => {
    const seen: string[] = [];
    const intent = {
      observeUserMessage: (turnId: string, text: string) => seen.push(`user:${turnId}:${text}`),
      observeToolResult: (turnId: string, tool: string) => seen.push(`tool:${turnId}:${tool}`),
      forgetTurn: (turnId: string) => seen.push(`forget:${turnId}`),
    };
    const step = scripted([
      { decision: { action: "tool_call", tool_calls: [call] }, blocked: false, text: "", server_text: false },
      final("Request blocked", { blocked: true }),
    ]);
    const requestStep: RequestStep = async (m, c) => {
      seen.push("model");
      return step(m, c);
    };
    const turn = await runChatTurn([], "hi", requestStep, async () => ({ ok: true, result: {} }), { intent, turnId: "t9" });
    expect(turn.turnId).toBe("t9");
    expect(seen).toEqual(["user:t9:hi", "model", "tool:t9:get_balances", "model", "forget:t9"]);
  });

  it("reports a missing wallet as a tool error instead of throwing", async () => {
    const turn = await runChatTurn(
      [], "balance?",
      scripted([{ decision: { action: "tool_call", tool_calls: [call] }, blocked: false, text: "", server_text: false }, final("Connect first.")]),
      null,
    );
    expect(turn.toolResults[0]).toMatchObject({ ok: false, error: { code: "WALLET_NOT_CONNECTED" } });
  });

  describe("proposals from a blocked turn", () => {
    const propose = { ...call, id: "p1", name: "propose_transfer", arguments: '{"recipient":"Rahul","amountEth":"0.05"}' };
    const proposed = (id: string) => ({ ok: true as const, result: { status: "awaiting_user_approval", review: { proposalId: id } } });
    const blocked = final("Request blocked by a safety check", { blocked: true });
    // A card alone ends the turn (closesTurn), so these steps also read a balance: the turn goes on, and its next step
    // can be blocked or fail.
    const read = { ok: true as const, result: { balances: [] } };

    it("withdraws every proposal the turn created when a later step is blocked", async () => {
      const withdrawn: string[] = [];
      const ids = ["prop-1", "prop-2"];
      const turn = await runChatTurn(
        [], "send",
        scripted([{ decision: { action: "tool_call", tool_calls: [propose, { ...propose, id: "p2" }, call] }, blocked: false, text: "", server_text: false }, blocked]),
        async (name) => (name === "get_balances" ? read : proposed(ids.shift()!)),
        { withdrawProposal: (id) => (withdrawn.push(id), true) },
      );
      expect(turn.blocked).toBe(true);
      expect(turn.proposalIds).toEqual(["prop-1", "prop-2"]);
      expect(withdrawn).toEqual(["prop-1", "prop-2"]);
      expect(turn.withdrawnProposalIds).toEqual(["prop-1", "prop-2"]);
    });

    it("withdraws what the turn created when a later step fails, and still throws the error", async () => {
      const withdrawn: [string, string][] = [];
      let requests = 0;
      const failing: RequestStep = async () => {
        if (requests++ === 0) return { decision: { action: "tool_call", tool_calls: [propose, call] }, blocked: false, text: "", server_text: false };
        throw new ModelUnavailableError("The AI model did not answer.");
      };
      const forgotten: string[] = [];
      const intent = { observeUserMessage() {}, observeToolResult() {}, forgetTurn: (id: string) => forgotten.push(id) } as never;
      const error = await runChatTurn([], "send", failing, async (name) => (name === "get_balances" ? read : proposed("prop-1")), {
        turnId: "t1",
        intent,
        withdrawProposal: (id, why) => (withdrawn.push([id, why]), true),
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ModelUnavailableError);
      expect((error as { withdrawn?: number }).withdrawn).toBe(1);
      expect(withdrawn).toEqual([["prop-1", "failed"]]);
      expect(forgotten).toEqual(["t1"]);
    });

    it("counts a limit-order card as a proposal, so a blocked turn withdraws it too", async () => {
      const withdrawn: string[] = [];
      const limit = { ...call, id: "l1", name: "propose_limit_order", arguments: '{"sellToken":"ETH","buyToken":"USDC","sellAmount":"0.1","limitPrice":"2500"}' };
      const turn = await runChatTurn(
        [], "sell",
        scripted([{ decision: { action: "tool_call", tool_calls: [limit, call] }, blocked: false, text: "", server_text: false }, blocked]),
        async (name) => (name === "get_balances" ? read : { ok: true as const, result: { status: "awaiting_user_approval", proposalId: "lo_1", summary: {}, message: "card" } }),
        { withdrawProposal: (id) => (withdrawn.push(id), true) },
      );
      expect(turn.proposalIds).toEqual(["lo_1"]);
      expect(withdrawn).toEqual(["lo_1"]);
      // A result that asks for a value creates nothing.
      const asked = await runChatTurn(
        [], "sell",
        scripted([{ decision: { action: "tool_call", tool_calls: [limit] }, blocked: false, text: "", server_text: false }, final("Which price?")]),
        async () => ({ ok: true as const, result: { status: "needs_clarification", questions: ["price?"] } }),
        {},
      );
      expect(asked.proposalIds).toEqual([]);
    });

    it("keeps proposals of a turn that is not blocked", async () => {
      const withdrawn: string[] = [];
      const turn = await runChatTurn(
        [], "send",
        scripted([{ decision: { action: "tool_call", tool_calls: [propose] }, blocked: false, text: "", server_text: false }, final("Review it.")]),
        async () => proposed("prop-1"),
        { withdrawProposal: (id) => (withdrawn.push(id), true) },
      );
      expect(turn.proposalIds).toEqual(["prop-1"]);
      expect(withdrawn).toEqual([]);
      expect(turn.withdrawnProposalIds).toEqual([]);
    });

    it("does not count results without a created proposal, and survives a failing withdrawal", async () => {
      const results = [
        { ok: false as const, error: { code: "INVALID_ARGUMENTS" as const, message: "bad" } },
        { ok: true as const, result: { status: "needs_clarification" } },
        proposed("prop-a"),
        proposed("prop-b"),
      ];
      const calls = results.map((_, i) => ({ ...propose, id: `c${i}` }));
      const turn = await runChatTurn(
        [], "send",
        scripted([{ decision: { action: "tool_call", tool_calls: calls }, blocked: false, text: "", server_text: false }, blocked]),
        async () => results.shift()!,
        {
          withdrawProposal: (id) => {
            if (id === "prop-a") throw new Error("boom");
            return true;
          },
        },
      );
      expect(turn.proposalIds).toEqual(["prop-a", "prop-b"]);
      expect(turn.withdrawnProposalIds).toEqual(["prop-b"]);
    });

    it("with the real controller, a blocked turn leaves no approvable proposal", async () => {
      const sender = "0x0000000000000000000000000000000000000a11";
      const provider = new MockEip1193Provider({ account: sender, balances: { [sender]: 10n ** 19n } });
      const book = new AddressBook([{ name: "Rahul", address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }]);
      const intent = createIntentLayerV12();
      const controller = new AccessController({
        wallet: new Eip1193Wallet(provider),
        network: NETWORKS.anvil,
        policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
        addressBook: book,
        intentLayer: intent,
      });
      const registry = new AgentToolRegistry(controller.agentPort(), book);
      const turn = await runChatTurn(
        [], "send 0.05 ETH to Rahul",
        scripted([{ decision: { action: "tool_call", tool_calls: [propose, call] }, blocked: false, text: "", server_text: false }, blocked]),
        (name, args) => registry.dispatch(name, args),
        { intent, withdrawProposal: (id) => controller.withdrawFromBlockedTurn(id).state === "cancelled" },
      );
      expect(turn.withdrawnProposalIds).toHaveLength(1);
      const review = controller.getReview(turn.withdrawnProposalIds[0]!);
      expect(review).toMatchObject({ state: "cancelled", canProceed: false, error: { code: "TURN_BLOCKED" } });
      await expect(controller.approve(review.proposalId, review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
      expect(provider.sent).toHaveLength(0);
    });
  });
});

describe("Stop", () => {
  const propose = { ...call, id: "p1", name: "propose_transfer", arguments: '{"recipient":"Rahul","amountEth":"0.05"}' };
  const earlier: ConversationMessage = { role: "user", parts: [{ type: "text", text: "earlier" }] };

  /** A model request that waits until Stop, then fails as httpRequestStep does. */
  const untilStopped: RequestStep = (_m, _c, stop) =>
    new Promise((_, reject) => stop?.addEventListener("abort", () => reject(new TurnStoppedError()), { once: true }));

  it("during a model request: the turn ends at once, reported as stopped", async () => {
    const stop = new AbortController();
    const messages = [earlier];
    const seen: string[] = [];
    const intent = { observeUserMessage: () => {}, observeToolResult: () => {}, forgetTurn: (id: string) => seen.push(`forget:${id}`) };
    const pending = runChatTurn(messages, "send", untilStopped, null, { stop: stop.signal, intent, turnId: "t1" });
    stop.abort();
    const turn = await pending;
    expect(turn).toMatchObject({ stopped: true, blocked: false, answer: TURN_STOPPED });
    expect(messages[0]).toBe(earlier); // the caller leaves the stopped turn out next time (its status)
    expect(seen).toEqual(["forget:t1"]);
  });

  it("during a tool call: the call finishes, the next does not start, and what it set up is withdrawn", async () => {
    const stop = new AbortController();
    const requests: string[] = [];
    const step: RequestStep = async (_m, choice) => {
      requests.push(choice);
      return { decision: { action: "tool_call", tool_calls: [propose, { ...propose, id: "p2" }] }, blocked: false, text: "", server_text: false };
    };
    const dispatched: string[] = [];
    const withdrawn: string[] = [];
    const messages = [earlier];
    const turn = await runChatTurn(
      messages, "send", step,
      async (name) => {
        dispatched.push(name);
        stop.abort(); // pressed while the first call runs
        return { ok: true, result: { status: "awaiting_user_approval", review: { proposalId: "prop-1" } } };
      },
      { stop: stop.signal, withdrawProposal: (id, why) => (withdrawn.push(`${id}:${why}`), true) },
    );
    expect(turn.stopped).toBe(true);
    expect(dispatched).toEqual(["propose_transfer"]);
    expect(requests).toEqual(["auto"]); // no request after Stop
    expect(withdrawn).toEqual(["prop-1:stopped"]);
    expect(turn.withdrawnProposalIds).toEqual(["prop-1"]);
    expect(messages[0]).toBe(earlier); // the caller leaves the stopped turn out next time (its status)
  });

  it("before the turn starts: nothing is sent", async () => {
    const stop = new AbortController();
    stop.abort();
    const step = scripted([final("never")]);
    const turn = await runChatTurn([], "hi", step, null, { stop: stop.signal });
    expect(turn.stopped).toBe(true);
    expect(step.choices).toEqual([]);
  });

  it("a blocked turn still withdraws as blocked", async () => {
    const why: string[] = [];
    await runChatTurn(
      [], "send",
      // With a read in the step, the card does not end the turn (closesTurn), so the next step can be blocked.
      scripted([{ decision: { action: "tool_call", tool_calls: [propose, call] }, blocked: false, text: "", server_text: false }, final("Request blocked", { blocked: true })]),
      async (name) => (name === "get_balances" ? { ok: true, result: { balances: [] } } : { ok: true, result: { status: "awaiting_user_approval", review: { proposalId: "prop-1" } } }),
      { withdrawProposal: (_id, w) => (why.push(w), true) },
    );
    expect(why).toEqual(["blocked"]);
  });

  it("httpRequestStep aborts its request, and says the user stopped it, not that the server is down", async () => {
    const stop = new AbortController();
    let signal: AbortSignal | undefined;
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }) as unknown as typeof fetch;
    const pending = httpRequestStep("c", fetchImpl)([], "auto", stop.signal);
    stop.abort();
    await expect(pending).rejects.toBeInstanceOf(TurnStoppedError);
    expect(signal?.aborted).toBe(true);
  });
});

describe("debug mode", () => {
  const traced = async (steps: ChatStep[], dispatch: Parameters<typeof runChatTurn>[3], options = {}) => {
    const events: TraceEvent[] = [];
    const turn = await runChatTurn([], "send", scripted(steps), dispatch, { ...options, trace: (e) => events.push(e) });
    return { turn, events, kinds: events.map((e) => e.kind) };
  };
  const loopMessages = (events: TraceEvent[]) =>
    events.flatMap((e) => (e.kind === "loop" ? [e.message] : []));

  it("traces the message sent, each request, each tool call and the turn's end, in order", async () => {
    const { events, kinds } = await traced(
      [{ decision: { action: "tool_call", tool_calls: [call] }, blocked: false, text: "", server_text: false }, final("1 ETH.")],
      async () => ({ ok: false, error: { code: "WALLET_NOT_CONNECTED", message: "x" } }),
    );
    expect(kinds).toEqual(["prompt", "step", "tool", "step", "turn_end"]);
    expect(events[0]).toMatchObject({ kind: "prompt", original: "send", sent: "send", masked: null });
    expect(events[2]).toMatchObject({ kind: "tool", by: "model", name: "get_balances", args: call.arguments, toModel: JSON.stringify({ ok: false, error: { code: "WALLET_NOT_CONNECTED", message: "x" } }), ok: false, errorCode: "WALLET_NOT_CONNECTED", message: "x" });
    expect(events.every((e) => e.at >= 0)).toBe(true);
  });

  it("splits the turn's time using the server's own timings", async () => {
    const serverEvents: ServerEvent[] = [
      { type: "guardrail", stage: "input", guardrail: "G", outcome: "passed", duration_ms: 2 },
      { type: "model_call", purpose: "normal", duration_ms: 40, stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 }, warnings: [], request: {}, response: {} },
    ];
    const { events } = await traced([final("Hi.", { events: serverEvents })], null);
    expect(events.at(-1)).toMatchObject({ kind: "turn_end", modelMs: 40, guardrailMs: 2, toolMs: 0, blocked: false });
  });

  it("records the loop's own decisions: only proposals offered, tools turned off, giving up", async () => {
    const proposal = { ...call, id: "p1", name: "propose_transfer" };
    const { events } = await traced(
      [
        { decision: { action: "tool_call", tool_calls: [call] }, blocked: false, text: "", server_text: false },
        // The finishing round: a proposal whose result leaves nothing waiting, so the turn goes on without tools.
        { decision: { action: "tool_call", tool_calls: [proposal] }, blocked: false, text: "", server_text: false },
        { decision: { action: "tool_call", tool_calls: [call] }, blocked: false, text: "", server_text: false },
      ],
      async () => ({ ok: true, result: {} }),
      { maxToolRounds: 1 },
    );
    const loop = loopMessages(events);
    expect(loop[0]).toMatch(/only proposals and questions are offered/);
    expect(loop[1]).toMatch(/tools are off for this request/);
    expect(loop[2]).toMatch(/still asked for tools/);
  });

  it("records the rollback of a blocked turn and every withdrawal, failures included", async () => {
    const propose = { ...call, name: "propose_transfer" };
    const ids = ["prop-1", "prop-2"];
    const { events } = await traced(
      [{ decision: { action: "tool_call", tool_calls: [propose, { ...propose, id: "c2" }] }, blocked: false, text: "", server_text: false }, final("x", { blocked: true })],
      async () => ({ ok: true, result: { review: { proposalId: ids.shift()! } } }),
      { withdrawProposal: (id: string) => { if (id === "prop-2") throw new Error("boom"); return true; } },
    );
    const loop = loopMessages(events);
    expect(loop[0]).toMatch(/turn blocked: it stays out of the conversation/);
    expect(loop).toContain("withdrew proposal prop-1");
    expect(loop).toContain("could not withdraw proposal prop-2: boom");
  });

  it("still collects each step's exchange for code written before the timeline", async () => {
    const exchange = { request: { messages: [] }, response: { parts: [] } };
    expect((await traced([final("Hi.")], null)).turn.exchanges).toEqual([]); // normal mode
    expect((await traced([final("Hi.", { exchange })], null)).turn.exchanges).toEqual([exchange]);
  });

  it("a failing debug view never breaks the turn", async () => {
    const turn = await runChatTurn([], "hi", scripted([final("Hello.")]), null, {
      trace: () => { throw new Error("render bug"); },
    });
    expect(turn.answer).toBe("Hello.");
  });

  const health = (body: unknown, ok = true) =>
    (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

  it("is on only when /health says debug: true", async () => {
    expect(await fetchDebugMode("h", health({ status: "ok", debug: true }))).toBe(true);
  });

  it.each([
    ["debug false", health({ status: "ok", debug: false })],
    ["no debug field (older server)", health({ status: "ok" })],
    ["a truthy non-boolean", health({ debug: "true" })],
    ["an error status", health({ debug: true }, false)],
    ["an unreachable server", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch],
  ])("stays off for %s", async (_name, fetchImpl) => {
    expect(await fetchDebugMode("h", fetchImpl)).toBe(false);
  });
});

describe("withFirstToolCall", () => {
  it("answers the first step with the fixed call, then hands every later step to the model", async () => {
    const seen: ToolChoice[] = [];
    const model: RequestStep = async (_m, choice) => {
      seen.push(choice);
      return { decision: { action: "final_response", tool_calls: [], content: "done" }, blocked: false, text: "done", server_text: false };
    };
    const step = withFirstToolCall(model, "propose_transfer", { recipient: "0xabc", amountEth: "0.8" });
    const first = await step([], "auto");
    expect(first.decision.action).toBe("tool_call");
    expect(first).toMatchObject({ text: "", server_text: false }); // the page's call carries no model words
    expect(first.decision.tool_calls[0]).toMatchObject({ name: "propose_transfer", arguments: JSON.stringify({ recipient: "0xabc", amountEth: "0.8" }) });
    expect(seen).toEqual([]);
    expect((await step([], "auto")).decision.content).toBe("done");
    expect(seen).toEqual(["auto"]);
  });

  it("never forces a call on a step where tools are switched off", async () => {
    const model: RequestStep = async () => ({ decision: { action: "final_response", tool_calls: [], content: "x" }, blocked: false, text: "x", server_text: false });
    const step = withFirstToolCall(model, "propose_transfer", {});
    expect((await step([], "none")).decision.action).toBe("final_response");
  });
});

describe("chat server token (X-Chat-Token)", () => {
  function recording() {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, json: async () => ({ decision: { action: "final_response", tool_calls: [], content: "ok" } }) };
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }
  const header = (init: RequestInit | undefined) => (init?.headers as Record<string, string>)[CHAT_TOKEN_HEADER];

  it("is sent on /chat and /health when configured", async () => {
    const { calls, fetchImpl } = recording();
    await httpRequestStep("c", fetchImpl, "tok-0123456789abcdef")([], "auto");
    await fetchDebugMode("h", fetchImpl, "tok-0123456789abcdef");
    expect(calls.map((c) => header(c.init))).toEqual(["tok-0123456789abcdef", "tok-0123456789abcdef"]);
  });

  it("is left out when not configured (the server then refuses with 403)", async () => {
    const { calls, fetchImpl } = recording();
    await httpRequestStep("c", fetchImpl)([], "auto");
    await fetchDebugMode("h", fetchImpl);
    expect(calls.map((c) => header(c.init))).toEqual([undefined, undefined]);
  });
});

describe("when the message was sent (#554)", () => {
  it("is written as the chat server reads it: weekday, date and time, in local time", () => {
    expect(sentAtOf(new Date(2026, 11, 3, 13, 41, 59))).toBe("Thursday 2026-12-03 13:41");
    expect(sentAtOf(new Date(2027, 0, 4, 9, 5))).toBe("Monday 2027-01-04 09:05");
  });

  it("goes with every request of a turn, the same each time", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const step = bodies.length === 1
        ? { decision: { action: "tool_call", tool_calls: [{ type: "tool_call", id: "c1", name: "get_balances", arguments: "{}" }] } }
        : { decision: { action: "final_response", tool_calls: [], content: "You have 1 ETH." } };
      return { ok: true, status: 200, json: async () => step };
    }) as unknown as typeof fetch;
    const dispatch = async () => ({ ok: true as const, result: { balance: "1" } });
    await runChatTurn([], "what's my balance?", httpRequestStep("c", fetchImpl), dispatch, { sentAt: "Thursday 2026-12-03 13:41" });
    expect(bodies.map((b) => b.sent_at)).toEqual(["Thursday 2026-12-03 13:41", "Thursday 2026-12-03 13:41"]);
  });
});

describe("httpRequestStep reply", () => {
  it("keeps the whole model reply: words with tool calls, reasoning, a cut-off, and whose text it is", async () => {
    const reply: ChatStep = {
      decision: { action: "tool_call", tool_calls: [call] }, blocked: false,
      text: "Checking your balance.", server_text: false, reasoning: "need balance", incomplete: "max_tokens",
    };
    const fetchImpl = (async () => new Response(JSON.stringify(reply))) as unknown as typeof fetch;
    expect(await httpRequestStep("c", fetchImpl)([], "auto")).toEqual(reply);
  });
});

describe("model unavailable (Direct mode hint, issue #22)", () => {
  const respond = (status: number, body: unknown) =>
    (async () => ({ ok: status < 400, status, json: async () => body })) as unknown as typeof fetch;

  it("is reported when the chat server cannot be reached", async () => {
    const down = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    await expect(httpRequestStep("c", down)([], "auto")).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it.each([502, 503, 504])("is reported when the server says the model failed (%i), keeping its message", async (status) => {
    const err = await httpRequestStep("c", respond(status, { error: "model provider failed" }))([], "auto").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelUnavailableError);
    expect((err as Error).message).toBe("model provider failed");
  });

  it("is reported for a 502 page that is not JSON (a proxy in between)", async () => {
    const html = (async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("Unexpected token <"); } })) as unknown as typeof fetch;
    await expect(httpRequestStep("c", html)([], "auto")).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it.each([400, 403, 415, 500])("is not reported for other errors (%i): those are not a model outage", async (status) => {
    const err = await httpRequestStep("c", respond(status, { error: "nope" }))([], "auto").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ModelUnavailableError);
  });

  it("still shows the page's own message for a 502 without one", async () => {
    const err = await httpRequestStep("c", respond(502, {}))([], "auto").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelUnavailableError);
    expect((err as Error).message).toMatch(/AI model did not answer/);
  });
});

describe("chat request failures", () => {
  const respond = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;

  it("says the chat server is unreachable when the request cannot be made", async () => {
    const down = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    await expect(httpRequestStep("c", down)([], "auto")).rejects.toThrow(CHAT_SERVER_UNREACHABLE);
  });

  it("passes on the chat server's own message", async () => {
    await expect(httpRequestStep("c", respond(502, JSON.stringify({ error: "The AI model did not answer. Try again." })))([], "auto")).rejects.toThrow(
      "The AI model did not answer. Try again.",
    );
  });

  it("explains a status without a message, and a reply that is not JSON", async () => {
    await expect(httpRequestStep("c", respond(403, "{}"))([], "auto")).rejects.toThrow(/CHAT_TOKEN and VITE_CHAT_TOKEN match/);
    await expect(httpRequestStep("c", respond(500, "<html>oops</html>"))([], "auto")).rejects.toThrow(/restart the chat server/);
    await expect(httpRequestStep("c", respond(200, "not json"))([], "auto")).rejects.toThrow(/could not be read/);
  });
});

describe("the note on who can see the user's internet address", () => {
  const health = (body: unknown, ok = true) =>
    (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

  it.each(["local", "direct", "proxy", "zkapi", "zkapi_proxy"] as const)("reads model_route %s from /health", async (route) => {
    expect(await fetchModelRoute("h", health({ status: "ok", model_route: route }))).toBe(route);
  });

  it.each([
    ["no model_route (older server)", health({ status: "ok" })],
    ["an unexpected value", health({ model_route: "socks5h://127.0.0.1:9050" })],
    ["an error status", health({ model_route: "proxy" }, false)],
    ["an unreachable server", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch],
  ])("is unknown for %s, and then says nothing", async (_name, fetchImpl) => {
    const route = await fetchModelRoute("h", fetchImpl);
    expect(route).toBe("unknown");
    expect(modelRouteNote(route)).toBe("");
  });

  it("says who sees the address, and never promises anonymity", () => {
    expect(modelRouteNote("local")).toMatch(/runs on this computer/);
    expect(modelRouteNote("direct")).toMatch(/can see your internet address.*LLM_PROXY_URL/);
    expect(modelRouteNote("proxy")).toMatch(/sees the proxy's address, not yours.*API key still tells it which account/);
    expect(modelRouteNote("zkapi")).toMatch(/zkAPI client.*cannot tell which account.*unless the zkAPI client is set to use Tor/);
    expect(modelRouteNote("zkapi_proxy")).toMatch(/through your proxy and the zkAPI client.*neither sees your internet address/);
    for (const route of ["local", "direct", "proxy", "zkapi", "zkapi_proxy"] as const) expect(modelRouteNote(route)).not.toMatch(/anonym/i);
  });
});

describe("the warning that the zkAPI client is down or wrong (#200)", () => {
  const health = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

  it("reads the client's state and the fallback from /health", async () => {
    expect(await fetchZkapiClient("h", health({ zkapi: { client: "unreachable", fallback: "local" } }))).toEqual({ client: "unreachable", fallback: "local" });
    expect(await fetchZkapiClient("h", health({ zkapi: { client: "wrong", fallback: "none" } }))).toEqual({ client: "wrong", fallback: "none" });
  });

  it.each([
    ["another model (no zkapi key)", health({ status: "ok" })],
    ["an unexpected value", health({ zkapi: { client: "maybe" } })],
    ["an error status", health({ zkapi: { client: "ok" } }, false)],
    ["an unreachable server", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch],
  ])("is null for %s", async (_name, fetchImpl) => {
    expect(await fetchZkapiClient("h", fetchImpl)).toBeNull();
  });

  it("says nothing while the client answers", () => {
    expect(zkapiClientNote(null)).toBe("");
    expect(zkapiClientNote({ client: "ok", fallback: "local" })).toBe("");
  });

  it("warns right away, and says what a message will get", () => {
    expect(zkapiClientNote({ client: "unreachable", fallback: "local" })).toMatch(/does not answer.*model on this computer.*minute/);
    expect(zkapiClientNote({ client: "wrong", fallback: "none" })).toMatch(/not an OpenAI-compatible server.*will fail/);
  });

  it("names the client and its setting when routing or the judge has its own (#298)", async () => {
    const zkapi = await fetchZkapiClient("h", health({ zkapi: { client: "unreachable", fallback: "none", lane: "judge", clients: { chat: "ok", judge: "unreachable" } } }));
    expect(zkapi).toEqual({ client: "unreachable", fallback: "none", lane: "judge" });
    expect(zkapiClientNote(zkapi)).toMatch(/^The zkAPI client for the intent judge does not answer\..*check model\.zkapi\.judge_base_url/);
    expect(zkapiClientNote({ client: "wrong", fallback: "none", lane: "route" })).toMatch(/where the zkAPI client for routing should be.*model\.zkapi\.route_base_url/);
    expect(zkapiClientNote({ client: "unreachable", fallback: "none" })).toMatch(/check model\.zkapi\.base_url/);
  });

  it("says nothing about the client while the private connection is down: that note says what is wrong (#260)", async () => {
    const zkapi = await fetchZkapiClient("h", health({ zkapi: { client: "private_connection", fallback: "local" } }));
    expect(zkapi).toEqual({ client: "private_connection", fallback: "local" });
    expect(zkapiClientNote(zkapi)).toBe("");
  });
});


describe("the private connection (#260)", () => {
  const privateDown = (reason: string) =>
    (async () => Response.json({ error: "server words", code: "PRIVATE_CONNECTION", reason }, { status: 503 })) as unknown as typeof fetch;

  it("a message the private connection could not send is a PrivateConnectionError in plain words, not a model error", async () => {
    const down = await httpRequestStep("c", privateDown("down"))([], "auto").catch((e: unknown) => e);
    expect(down).toBeInstanceOf(PrivateConnectionError);
    expect(down).toMatchObject({ reason: "down", message: PRIVATE_CONNECTION_DOWN });
    expect(down).not.toBeInstanceOf(ModelUnavailableError);
    const unreachable = await httpRequestStep("c", privateDown("unreachable"))([], "auto").catch((e: unknown) => e);
    expect(unreachable).toMatchObject({ reason: "unreachable", message: PRIVATE_CONNECTION_UNREACHABLE });
  });

  it("allowDirect is sent only for a turn the user allowed, and the turn says it went directly", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const step = { decision: { action: "final_response", tool_calls: [], content: "hi" }, blocked: false, text: "hi" };
      return Response.json(body.allowDirect === true ? { ...step, sentDirectly: true } : step);
    }) as unknown as typeof fetch;
    const step = httpRequestStep("c", fetchImpl);
    const plain = await runChatTurn([], "hello", step, null);
    const direct = await runChatTurn([], "hello", step, null, { allowDirect: true });
    expect(bodies.map((b) => b.allowDirect)).toEqual([undefined, true]);
    expect(plain.sentDirectly).toBeUndefined();
    expect(direct.sentDirectly).toBe(true);
  });

  it("the private window is known from ?private_window=1, then from this browser's own storage", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(takePrivateWindow("", storage)).toBe(false); // a normal window
    expect(takePrivateWindow("?private_window=1", storage)).toBe(true);
    expect(store.get(PRIVATE_WINDOW_KEY)).toBe("1");
    expect(takePrivateWindow("", storage)).toBe(true); // a reload or a new tab in the same profile
    expect(takePrivateWindow("?private_window=1", null)).toBe(true); // storage blocked: this load still counts
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(takePrivateWindow("", blocked)).toBe(false);
  });

  it("/health private_connection: off, ok or down; anything else is unknown", async () => {
    const health = (value: unknown) => (async () => Response.json({ private_connection: value })) as unknown as typeof fetch;
    for (const value of ["off", "ok", "down"]) expect(await fetchPrivateConnection("h", health(value))).toBe(value);
    expect(await fetchPrivateConnection("h", health("sideways"))).toBe("unknown");
    expect(await fetchPrivateConnection("h", (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch)).toBe("unknown");
  });
});

describe("createdProposalIds", () => {
  it("counts a new card, but not an open card the controller returned again", () => {
    const review = { proposalId: "p-1" };
    expect(createdProposalIds({ ok: true, result: { status: "awaiting_user_approval", review } })).toEqual(["p-1"]);
    expect(createdProposalIds({ ok: true, result: { status: "awaiting_user_approval", review, alreadyOpen: true } })).toEqual([]);
  });
});

describe("one model request for a plain proposal (closesTurn)", () => {
  const transfer = { type: "tool_call" as const, id: "t1", name: "propose_transfer", arguments: "{}" };
  const ask = { type: "tool_call" as const, id: "a1", name: "ask_clarification", arguments: "{}" };
  const words = "I've asked the app to prepare 0.1 ETH to Rahul for you to check.";
  const calling = (calls: ChatStep["decision"]["tool_calls"], text = words, extra: Partial<ChatStep> = {}): ChatStep => ({
    decision: { action: "tool_call", tool_calls: calls }, blocked: false, text, server_text: false, ...extra,
  });
  const waiting = { ok: true as const, result: { status: "awaiting_user_approval", review: { proposalId: "p-1" } } };
  const asked = { ok: true as const, result: { status: "asked", questions: [] } };

  it("a transfer whose card was made takes one request, and the words that came with the call are the answer", async () => {
    const step = scripted([calling([transfer]), final("unused")]);
    const messages: ConversationMessage[] = [];
    const recorded: TurnEvent[] = [];
    const events: TraceEvent[] = [];
    const turn = await runChatTurn(messages, "send 0.1 ETH to Rahul", step, async () => waiting, { record: (e) => recorded.push(e), trace: (e) => events.push(e) });
    expect(step.choices).toEqual(["auto"]);
    expect(turn.answer).toBe(words);
    expect(turn.proposalIds).toEqual(["p-1"]);
    // The words stay with the calls; no second assistant message repeats them.
    expect(messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "send 0.1 ETH to Rahul" }] },
      { role: "assistant", parts: [{ type: "text", text: words }, transfer] },
      { role: "tool", parts: [expect.objectContaining({ tool_call_id: "t1", is_error: false })] },
    ]);
    expect(recorded.at(-1)).toEqual({ kind: "answer", text: "", by: "model", step: null });
    expect(events.filter((e) => e.kind === "step")).toHaveLength(1);
    expect(events.some((e) => e.kind === "loop" && e.message.startsWith("closing round skipped"))).toBe(true);
  });

  it("an ask_clarification card takes one request too", async () => {
    const step = scripted([calling([ask], "I need one detail first."), final("unused")]);
    const turn = await runChatTurn([], "send some ETH", step, async () => asked);
    expect(step.choices).toEqual(["auto"]);
    expect(turn.answer).toBe("I need one detail first.");
  });

  it("a failed proposal or a read call still gets the next request, which answers", async () => {
    const cases: [ChatStep, ToolResult][] = [
      [calling([transfer]), { ok: false, error: { code: "INVALID_ARGUMENTS", message: "x" } }],
      [calling([transfer]), { ok: true, result: { status: "rejected_by_checks", review: { proposalId: "p-1" }, message: "x" } }],
      [calling([call]), { ok: true, result: { balanceEth: "1" } }],
    ];
    for (const [first, result] of cases) {
      const step = scripted([first, final("Here is why.")]);
      const turn = await runChatTurn([], "send", step, async () => result);
      expect(step.choices).toEqual(["auto", "auto"]);
      expect(turn.answer).toBe("Here is why.");
    }
  });

  it("the next request sees the words that came with the calls", async () => {
    const seen: ConversationMessage[][] = [];
    const steps = [calling([call], "Let me look at your balance."), final("You have 1 ETH.")];
    const step: RequestStep = async (m) => (seen.push(m), steps.shift()!);
    await runChatTurn([], "balance?", step, async () => ({ ok: true, result: { balanceEth: "1" } }));
    expect(seen[1]![1]).toEqual({ role: "assistant", parts: [{ type: "text", text: "Let me look at your balance." }, call] });
  });

  it("every call must leave a card or a question waiting on the user", () => {
    expect(closesTurn([transfer], [waiting], calling([transfer]))).toBe(true);
    expect(closesTurn([transfer, ask], [waiting, asked], calling([transfer, ask]))).toBe(true);
    // A read beside the proposal, an open card returned again, a group that cannot be sent together.
    expect(closesTurn([transfer, call], [waiting, { ok: true, result: {} }], calling([transfer, call]))).toBe(false);
    expect(closesTurn([transfer], [{ ok: true, result: { ...waiting.result, alreadyOpen: true } }], calling([transfer]))).toBe(false);
    expect(closesTurn([transfer], [{ ok: true, result: { status: "awaiting_user_approval", canProceed: false } }], calling([transfer]))).toBe(false);
    // An automatic payment, the access layer's own question, a wallet request's status on a proposal card.
    for (const status of ["auto_authorised", "needs_clarification", "awaiting_user_in_wallet"]) {
      expect(closesTurn([transfer], [{ ok: true, result: { status } }], calling([transfer]))).toBe(false);
    }
    // The tool registry's kind decides, not the name: a check, and a name the registry does not have.
    for (const name of ["check_transfer", "propose_unknown"]) expect(closesTurn([{ ...transfer, name }], [waiting], calling([transfer]))).toBe(false);
  });

  it("a MetaMask wallet request waiting on the user closes the turn, also when its card offers the smart-account upgrade", () => {
    const inWallet = { ok: true, result: { status: "awaiting_user_in_wallet", requestId: "r1", message: "Ready on a card in the app." } } as const;
    const requests = ["propose_scheduled_payment", "propose_recurring_payment", "propose_stream_payment", "propose_spending_budget", "propose_agent_spend_limit", "propose_revoke_permission", "propose_panic_button"];
    for (const name of requests) {
      const request = { ...transfer, name };
      // On a plain account too: the card itself asks the user to upgrade first (#366), so the model has nothing to add.
      expect(closesTurn([request], [inWallet], calling([request]))).toBe(true);
      for (const status of ["needs_clarification", "nothing_to_do", "invalid", "awaiting_user_approval"]) {
        expect(closesTurn([request], [{ ok: true, result: { status } }], calling([request]))).toBe(false);
      }
    }
    // The upgrade the user asked for: the model gets its result, as it may still have the card the user asked for to make.
    const upgrade = { ...transfer, name: "propose_smart_account_upgrade" };
    expect(closesTurn([upgrade], [inWallet], calling([upgrade]))).toBe(false);
  });

  it("never closes on a blocked, cut-off or server-written step", () => {
    for (const extra of [{ blocked: true }, { incomplete: "max_tokens" as const }, { server_text: true }]) {
      expect(closesTurn([transfer], [waiting], calling([transfer], words, extra))).toBe(false);
    }
  });

  // #554: the card says what the turn did. Before, a card without the model's words took one more model request only
  // to say it again; for a small local model that is most of the turn's time.
  it("a card closes the turn with or without the model's words", async () => {
    for (const text of ["", "  "]) expect(closesTurn([transfer], [waiting], calling([transfer], text))).toBe(true);
    const step = scripted([calling([transfer], ""), final("unused")]);
    const turn = await runChatTurn([], "send", step, async () => waiting);
    expect(step.choices).toEqual(["auto"]);
    expect(turn.answer).toBe("");
  });
});
