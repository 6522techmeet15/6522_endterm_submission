import { describe, expect, it } from "vitest";
import type { ChatStep, ServerEvent } from "@/features/chat/lib/chat-loop";
import { buildTurnRecord, flowColumns, type FlowEvent } from "@/features/chat/lib/turn-flow";

const guard = (stage: "input" | "output", guardrail: string, outcome: "passed" | "blocked" = "passed", reason?: string): ServerEvent => ({
  type: "guardrail",
  stage,
  guardrail,
  outcome,
  ...(reason ? { reason } : {}),
});
const call: ServerEvent = {
  type: "model_call",
  purpose: "normal",
  duration_ms: 800,
  stop_reason: "end_turn",
  usage: { input_tokens: 100, output_tokens: 20 },
  warnings: [],
  request: {},
  response: {},
};
const step = (response: Partial<ChatStep>, request = 1, extra = {}): FlowEvent => ({
  at: 0,
  kind: "step",
  request,
  toolChoice: "auto",
  roundTripMs: 900,
  response: { decision: { action: "final_response", tool_calls: [] }, blocked: false, text: "", server_text: false, ...response },
  ...extra,
});
const end = (extra = {}): FlowEvent => ({
  at: 0,
  kind: "turn_end",
  durationMs: 2000,
  modelMs: 1600,
  guardrailMs: 100,
  toolMs: 50,
  otherMs: 250,
  blocked: false,
  ...extra,
});
const prompt: FlowEvent = {
  at: 0,
  kind: "prompt",
  original: "send 0.5 ETH to 0xabc",
  sent: "send <AMT_1> ETH to <ADDR_1>",
  masked: ["amount", "address"],
};

describe("buildTurnRecord", () => {
  it("lays out a turn in order: message, guardrails, model, tools with their checks, model, answer", () => {
    const record = buildTurnRecord(
      [
        prompt,
        step({
          decision: {
            action: "tool_call",
            tool_calls: [
              {
                type: "tool_call",
                id: "c1",
                name: "propose_transfer",
                arguments: '{"to":"<ADDR_1>"}',
              },
            ],
          },
          events: [guard("input", "InjectionInputGuardrail"), call, guard("output", "SecretOutputGuardrail")],
        }),
        { kind: "audit", type: "policy.denied", reasonCode: "OVER_LIMIT" },
        { kind: "audit", type: "transaction.broadcast" },
        {
          at: 0,
          kind: "tool",
          name: "propose_transfer",
          args: '{"to":"<ADDR_1>"}',
          ok: false,
          errorCode: "CONFLICTS_WITH_USER",
          message: "not what you asked",
          durationMs: 30,
        },
        step(
          {
            decision: {
              action: "final_response",
              tool_calls: [],
              content: "I could not send that.",
            },
            events: [call],
          },
          2,
        ),
        end(),
      ],
      1,
    )!;
    expect(record.nodes.map((n) => n.kind)).toEqual(["prompt", "guardrails", "model", "guardrails", "tools", "model"]);
    expect(record.nodes[1]).toEqual({
      at: 0,
      kind: "guardrails",
      stage: "input",
      checks: [{ label: "Injection", ok: true }],
    });
    const tools = record.nodes[4];
    expect(tools?.kind === "tools" && tools.calls[0]).toMatchObject({
      layer: "Intent layer",
      code: "CONFLICTS_WITH_USER",
      checks: [
        { label: "Access-layer policy", ok: false, detail: "OVER_LIMIT" },
        { label: "transaction.broadcast", ok: true },
      ],
    });
    expect(record.nodes[5]).toMatchObject({
      kind: "model",
      reply: "I could not send that.",
      tokens: [100, 20],
    });
    expect(record.end).toEqual({ how: "answered", by: "Model answered" });
    expect(record.timing).toEqual({ model: 1600, guardrail: 100, tool: 50, other: 250 });
  });

  it("keeps what happened inside a model call: the model's own tool calls and what it got back", () => {
    const inner = [
      { kind: "call" as const, text: 'propose_swap {"amountIn": "0.001"}' },
      { kind: "result" as const, text: "No such tool available: propose_swap", error: true },
    ];
    const record = buildTurnRecord([prompt, step({ decision: { action: "final_response", tool_calls: [], content: "The tool is broken." }, events: [{ ...call, inner }] }), end()], 1);
    expect(record?.nodes.find((n) => n.kind === "model")).toMatchObject({ inner });
  });

  it("names the guardrail that blocked the turn and keeps the withheld reply out", () => {
    const record = buildTurnRecord(
      [
        prompt,
        step({
          blocked: true,
          decision: { action: "final_response", tool_calls: [], content: "blocked" },
          events: [call, guard("output", "SecretOutputGuardrail", "blocked", "a key in the reply")],
        }),
        end({ blocked: true }),
      ],
      1,
    )!;
    expect(record.nodes[1]).toMatchObject({ kind: "model", reply: null });
    expect(record.end).toEqual({
      how: "blocked",
      by: "Blocked by output guardrail: Secret",
      detail: "a key in the reply",
    });
  });

  it("ends on a page check that stopped the request, and on a turn handled on the device", () => {
    const egress = buildTurnRecord(
      [
        prompt,
        {
          at: 0,
          kind: "loop",
          message: "egress check stopped the request",
          check: "Egress check",
          stops: true,
        },
        end(),
      ],
      1,
    )!;
    expect(egress.end).toMatchObject({ how: "check", by: "Egress check" });
    const local = buildTurnRecord(
      [prompt, { at: 0, kind: "tool", name: "propose_transfer", ok: true, durationMs: 5 }, { at: 0, kind: "loop", message: "on this device", check: "Local first" }, end()],
      1,
    )!;
    expect(local.end).toEqual({ how: "local", by: "Handled on this device" });
  });

  it("never keeps the real values of calls the page wrote", () => {
    const record = buildTurnRecord(
      [
        step(
          {
            decision: {
              action: "tool_call",
              tool_calls: [
                {
                  type: "tool_call",
                  id: "c1",
                  name: "propose_transfer",
                  arguments: '{"to":"0xreal"}',
                },
              ],
            },
          },
          1,
          { pageWritten: true },
        ),
      ],
      1,
    )!;
    expect(JSON.stringify(record)).not.toContain("0xreal");
  });

  it("keeps the typed message and who chose each tool call, but no typed copy of a blocked turn", () => {
    const record = buildTurnRecord([prompt, { at: 0, kind: "tool", by: "device", name: "get_balances", args: "{}", ok: true, durationMs: 4 }, end()], 1)!;
    expect(record.nodes[0]).toMatchObject({ kind: "prompt", original: "send 0.5 ETH to 0xabc", text: "send <AMT_1> ETH to <ADDR_1>" });
    expect(record.nodes[1]).toMatchObject({ kind: "tools", calls: [{ by: "device", name: "get_balances" }] });
    const blocked = buildTurnRecord([prompt, step({ blocked: true, events: [guard("input", "SecretInputGuardrail", "blocked")] }), end({ blocked: true })], 1)!;
    expect(JSON.stringify(blocked)).not.toContain("0xabc");
  });

  it("keeps the tool result the model got, cut short when it is very long", () => {
    const tool = (toModel?: string): FlowEvent => ({ at: 0, kind: "tool", name: "read_document", ok: true, durationMs: 1, ...(toModel === undefined ? {} : { toModel }) });
    const record = buildTurnRecord([tool('{"ok":true,"result":{"balance":"<BAL_1>"}}'), tool("x".repeat(60_000)), tool()], 1)!;
    const calls = record.nodes[0]?.kind === "tools" ? record.nodes[0].calls : [];
    expect(calls[0]?.toModel).toBe('{"ok":true,"result":{"balance":"<BAL_1>"}}');
    expect(calls[1]?.toModel).toMatch(/^x{50000}… \(cut at 50000 characters\)$/);
    expect(calls[2]).not.toHaveProperty("toModel");
  });

  it("keeps each model call's full request and response, every message and tool list stored once", () => {
    const system = { role: "system", parts: [{ type: "text", text: "You are ETHPS." }] };
    const user = { role: "user", parts: [{ type: "text", text: "balance?" }] };
    const tools = [{ name: "get_balances", description: "d", parameters: {} }];
    const withBody = (messages: unknown[], reply: string): ServerEvent => ({
      ...call,
      request: { messages, tools, params: { tool_choice: "auto" } },
      response: { parts: [{ type: "text", text: reply }], stop_reason: "end_turn" },
    });
    const record = buildTurnRecord(
      [
        prompt,
        step({ request_id: 7, events: [withBody([system, user], "one")] }),
        step({ events: [withBody([system, user, { role: "assistant", parts: [{ type: "text", text: "one" }] }], "two")] }, 2),
        end(),
      ],
      1,
    )!;
    const models = record.nodes.filter((n) => n.kind === "model");
    expect(models[0]).toMatchObject({ serverRequest: 7, toolChoice: "auto", roundTripMs: 900 });
    const [a, b] = models.map((m) => (m.kind === "model" ? m.exchanges![0]! : null));
    expect(record.pool).toHaveLength(4); // system, user, assistant, the tool list
    expect(b!.messages.slice(0, 2)).toEqual(a!.messages);
    expect(record.pool![a!.messages[0]!]).toEqual(system);
    expect(record.pool![a!.tools!]).toEqual(tools);
    expect(b!.response).toMatchObject({ parts: [{ text: "two" }] });
  });

  it("keeps no model bodies for a blocked turn, and keeps page notes", () => {
    const leaked: ServerEvent = { ...call, request: { messages: [{ role: "user", parts: [{ type: "text", text: "sk-secret" }] }] }, response: {} };
    const record = buildTurnRecord(
      [prompt, step({ events: [leaked] }), { at: 3, kind: "loop", message: "stopped by the user" }, step({ blocked: true, events: [guard("output", "SecretOutputGuardrail", "blocked")] }, 2), end({ blocked: true })],
      1,
    )!;
    expect(record.withheld).toBe(true);
    expect(JSON.stringify(record)).not.toContain("sk-secret");
    expect(record.nodes).toContainEqual({ at: 3, kind: "note", detail: "stopped by the user" });
  });

  it("cuts long texts in the bodies to stay under the turn log's 1 MB limit", () => {
    const huge: ServerEvent = { ...call, request: { messages: [{ role: "user", parts: [{ type: "text", text: "y".repeat(1_200_000) }] }] }, response: {} };
    const record = buildTurnRecord([prompt, step({ events: [huge] }), end()], 1)!;
    expect(JSON.stringify(record).length).toBeLessThan(1_000_000);
    expect(record.cut).toBe(1);
  });

  it("lays a turn out as graph columns, side-by-side tool calls in one column", async () => {
    const { flowColumns } = await import("@/features/chat/lib/turn-flow");
    const tool = (name: string): FlowEvent => ({ at: 0, kind: "tool", name, ok: true, durationMs: 1 });
    const record = buildTurnRecord([prompt, step({ events: [call] }), tool("a"), tool("b"), end()], 1)!;
    const cols = flowColumns(record, 0);
    expect(cols.map((c) => c.map((it) => it.kind))).toEqual([["prompt"], ["privacy"], ["model"], ["tool", "tool"], ["end"]]);
    expect(cols[3]!.map((it) => it.id)).toEqual(["0:2:0", "0:2:1"]);
  });

  it("shows the routing call as its own box before the answer, and the skills the answer had with why", () => {
    const user = { role: "user", parts: [{ type: "text", text: "balance, then swap" }] };
    const routing: ServerEvent = {
      ...call,
      purpose: "route",
      duration_ms: 300,
      usage: { input_tokens: 40, output_tokens: 5 },
      route: { usable: true, skills: ["wallet", "swaps"] },
      request: { messages: [user], tools: [], params: {} },
    };
    const answer: ServerEvent = { ...call, skills: { wallet: "picked for this message", swaps: "picked for this message" } };
    const record = buildTurnRecord([prompt, step({ events: [routing, answer] }), end()], 1)!;
    const route = record.nodes.find((n) => n.kind === "route");
    expect(route).toMatchObject({ ms: 300, tokens: [40, 5], picked: ["wallet", "swaps"], usable: true });
    const model = record.nodes.find((n) => n.kind === "model");
    // The model box is the answer only: one call, its own time and tokens.
    expect(model).toMatchObject({ calls: 1, ms: 800, tokens: [100, 20], skills: answer.type === "model_call" ? answer.skills : {} });
    const cols = flowColumns(record, 0);
    expect(cols.map((c) => c[0]!.kind)).toEqual(["prompt", "privacy", "route", "model", "end"]);
    expect(cols[2]![0]).toMatchObject({ title: "Choosing skills", summary: "wallet, swaps", issue: false });
    expect(cols[3]![0]!.title).toBe("Model call 1");

    const none = buildTurnRecord([prompt, step({ events: [{ ...routing, route: { usable: true, skills: [] } }, call] }), end()], 1)!;
    expect(flowColumns(none, 0)[2]![0]).toMatchObject({ kind: "route", summary: "none needed" });
    // A blocked turn keeps no routing body either: it holds the user's message.
    const blocked = buildTurnRecord(
      [prompt, step({ blocked: true, blocked_reason: "secret", events: [routing, call] }), end({ blocked: true })],
      1,
    )!;
    expect(blocked.nodes.find((n) => n.kind === "route")).not.toHaveProperty("exchanges");
  });

  it("shows intent-v13's judge calls as boxes after the tool they ran in, with what code decided", () => {
    const request = { messages: ["send 0.001 eth to rahul"], proposal: { recipient: "Rahul", amount: "0.001 ETH" } };
    const yes = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };
    const call = { ms: 2100, stopReason: "end_turn", tokens: [300, 40] as [number, number], system: "S", prompt: "User messages: 1. send 0.001 eth to rahul", reply: JSON.stringify(yes) };
    const tool: FlowEvent = { at: 0, kind: "tool", name: "propose_transfer", ok: true, durationMs: 2500 };
    const record = buildTurnRecord(
      [{ kind: "judge", ms: 2200, request, answer: yes, call }, tool, { kind: "judge", ms: 2000, request, answer: { ...yes, verdict: "no" } }, { kind: "judge", ms: 5, request, error: "judge 502" }, tool, end()],
      1,
    )!;
    const calls = record.nodes[0]?.kind === "tools" ? record.nodes[0].calls : [];
    expect(calls.map((c) => c.judge?.map((j) => j.decision))).toEqual([["card"], ["ask", "ask"]]);
    const boxes = flowColumns(record, 0).flat().filter((it) => it.kind === "judge");
    expect(boxes.map((b) => [b.summary, b.issue])).toEqual([
      ["yes, message 1 → card", false],
      ["no, message 1 → asked the user", true],
      ["could not run → asked the user", true],
    ]);
    expect(boxes[0]?.meta).toBe("in propose_transfer · 2.1s · 300→40 tok");
  });

  it("shows a judge call about several payments as one box, with each payment's answer", () => {
    const one = (recipient: string) => ({ messages: ["send 0.001 eth to rahul and double that to priya"], proposal: { recipient, amount: "0.001 ETH" } });
    const yes = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };
    const payments = [{ request: one("Rahul"), answer: yes }, { request: one("Priya"), answer: { ...yes, verdict: "no" } }];
    const tool: FlowEvent = { at: 0, kind: "tool", name: "propose_batch_payment", ok: true, durationMs: 3000 };
    const record = buildTurnRecord([{ kind: "judge", ms: 3000, request: payments[0]!.request, answer: yes, payments }, tool, end()], 1)!;
    const boxes = flowColumns(record, 0).flat().filter((it) => it.kind === "judge");
    expect(boxes.map((b) => [b.summary, b.issue])).toEqual([["1: yes, message 1 → card; 2: no, message 1 → asked", true]]);
    expect(boxes[0]?.meta).toBe("in propose_batch_payment · 2 payments · 3.0s");
  });

  it("keeps no judge prompt or typed messages from a blocked turn", () => {
    const request = { messages: ["send 0.5 ETH to 0xabc"], proposal: { recipient: "0xabc", amount: "0.5 ETH" } };
    const call = { ms: 1, stopReason: "end_turn", tokens: [1, 1] as [number, number], system: "S", prompt: "send 0.5 ETH to 0xabc", reply: "{}" };
    const record = buildTurnRecord(
      [{ kind: "judge", ms: 1, request, call }, { at: 0, kind: "tool", name: "propose_transfer", ok: true, durationMs: 1 }, step({ blocked: true, events: [guard("output", "SecretOutputGuardrail", "blocked")] }), end({ blocked: true })],
      1,
    )!;
    expect(JSON.stringify(record.nodes)).not.toContain("0xabc");
  });

  it("leaves out a turn with nothing recorded", () => {
    expect(buildTurnRecord([], 1)).toBeNull();
  });
});
