import { judgeSaysYes, type JudgeAnswer, type JudgeRequest, type WithdrawJudgeRequest } from "#packages/core/intent/index.js";
import type { ChatStep, InnerStep, ServerEvent, ToolCaller, TraceEvent } from "./chat-loop";

/** Debug mode only: one finished turn as the Agent communication tab draws it, saved in .ethps-local/turns. */
export type TurnRecord = {
  at: number;
  durationMs: number;
  timing?: Timing;
  nodes: FlowNode[];
  end: TurnEnd;
  /** Messages and tool lists the model calls sent, each kept once; `ModelExchange` points into it. */
  pool?: unknown[];
  /** A blocked turn keeps no request or response bodies: they may hold the secret that was blocked. */
  withheld?: true;
  /** Long texts in the bodies were cut so the record stays under the chat server's 1 MB limit. */
  cut?: number;
};
type Timing = { model: number; guardrail: number; tool: number; other: number };
/** A placeholder the chat server put in place of a private value: "<AMT_1>", "<PERSON_2>" or "[REASON]" (span_reader/labels.py). */
const MASKED = /<([A-Z]+)_\d+>|\[([A-Z_]+)\]/g;
/** One model call as sent and answered. `messages` and `tools` are indexes into the turn's `pool`. */
export type ModelExchange = {
  purpose: "normal" | "repair" | "route";
  ms: number;
  stopReason: string;
  tokens: [number, number];
  messages: number[];
  tools: number | null;
  params: unknown;
  response: unknown;
};
export type FlowCheck = { label: string; ok: boolean; detail?: string; ms?: number };
/** The judge's model call as the chat server made it (debug mode only): what it sent and what came back. */
export type JudgeModelCall = { ms: number; stopReason: string; tokens: [number, number]; system: string; prompt: string; reply: string };
/** One payment of a judge call about several payments of one step: what was asked about it, and its answer. */
export type JudgePayment = { request: JudgeRequest; answer?: JudgeAnswer };
/**
 * intent-v13: one /judge call made inside a propose_* tool (services.ts). `error`: the judge could not run (the page
 * then asks the user). `call`: absent when the chat server is not in debug mode, or the call failed. `payments`: every
 * payment of a call about several (`request` and `answer` are then the first one's).
 */
export type JudgeTrace = { ms: number; request: JudgeRequest | WithdrawJudgeRequest; answer?: JudgeAnswer; error?: string; call?: JudgeModelCall; payments?: readonly JudgePayment[] };
/** A judge call on its tool's record, with what code decided from the answer: a card, or ask the user (any payment). */
export type FlowJudge = JudgeTrace & { decision: "card" | "ask" };
export type FlowTool = {
  by?: ToolCaller;
  name: string;
  args: string;
  /** The result as the model got it; absent when it never went to the model. */
  toModel?: string;
  ok: boolean;
  layer?: string;
  code?: string;
  message?: string;
  ms: number;
  proposalId?: string;
  walletRequestId?: string;
  checks: FlowCheck[];
  /** intent-v13's judge calls made inside this tool, oldest first. */
  judge?: FlowJudge[];
};
/** `at`: milliseconds since the turn started (older records have none). */
export type FlowNode = { at?: number } & (
  /** `original`: what the user typed (older records have none); `text`: what the model got (null: nothing). */
  | { kind: "prompt"; original?: string; text: string | null; masked: readonly string[] | null }
  | { kind: "check"; name: string; detail: string; stops: boolean }
  /** A page message that changed nothing on its own (e.g. a stop). */
  | { kind: "note"; detail: string }
  | { kind: "guardrails"; stage: "input" | "output"; checks: FlowCheck[] }
  /** The call that chose which skills (instructions and tools) the answer gets: once per user message (agent_core/skills.py). */
  | { kind: "route"; ms: number; tokens: [number, number]; picked: string[]; usable: boolean; exchanges?: ModelExchange[] }
  | {
      kind: "model";
      /** The chat server's #N in its log, the step's round trip and tool choice (older records have none). */
      serverRequest?: number;
      roundTripMs?: number;
      toolChoice?: "auto" | "none" | "finish";
      stopReason?: string;
      exchanges?: ModelExchange[];
      request: number;
      pageWritten: boolean;
      ms: number;
      tokens: [number, number];
      calls: number;
      warnings: string[];
      /** Older records have none. */
      inner?: InnerStep[];
      reply: string | null;
      toolCalls: { name: string; args: string }[];
      local: boolean;
      /** The optional skills the answer carried, each with why (agents with skills; older records have none). */
      skills?: Record<string, string>;
    }
  | { kind: "tools"; calls: FlowTool[] }
);
export type TurnEnd = {
  how: "answered" | "blocked" | "stopped" | "local" | "check" | "error";
  by: string;
  detail?: string;
};

export type FlowEvent =
  | TraceEvent
  | { kind: "audit"; type: string; reasonCode?: string | undefined }
  | ({ kind: "judge" } & JudgeTrace)
  | { kind: "error"; message: string };

/** What code decided from the judge's answer (packages/core/intent/layer/origin.ts): the same rule the layer applies. */
export const judgeDecision = (j: { request: JudgeRequest | WithdrawJudgeRequest; answer?: JudgeAnswer }): FlowJudge["decision"] =>
  j.answer !== undefined && judgeSaysYes(j.answer, "proposal" in j.request && j.request.proposal.when !== undefined) ? "card" : "ask";
/** A call about several payments: a card only when every payment gets one. */
const traceDecision = (j: JudgeTrace): FlowJudge["decision"] => (j.payments ?? [j]).every((p) => judgeDecision(p) === "card") ? "card" : "ask";

const INTENT = new Set(["MISSING_VALUE", "AMOUNT_UNCLEAR", "UNKNOWN_CONTACT", "AMBIGUOUS_CONTACT", "ALREADY_PROPOSED", "CONFLICTS_WITH_USER", "NOT_CHOSEN_BY_USER"]);
const ACCESS = new Set([
  "CONFIRMATION_REQUIRED",
  "APPROVAL_MISMATCH",
  "DUPLICATE_EXECUTION",
  "REVALIDATION_FAILED",
  "WRONG_NETWORK",
  "WALLET_NOT_CONNECTED",
  "PROPOSALS_PAUSED",
  "CHECKS_FAILED",
  "TURN_BLOCKED",
  "BATCH_MISMATCH",
  "ORDER_MISMATCH",
  "SIGNATURE_MISMATCH",
  "TOKEN_CONTRACT_INVALID",
]);
const layerOf = (code: string) => (INTENT.has(code) ? "Intent layer" : ACCESS.has(code) ? "Access layer" : "Tool");

/** Access-layer events with a readable name; any other is kept under its own type. */
const AUDITS: Record<string, [string, boolean]> = {
  "intent.validated": ["Intent layer", true],
  "policy.allowed": ["Access-layer policy", true],
  "policy.denied": ["Access-layer policy", false],
  "policy.proposals_paused": ["Proposals paused", false],
  "approval.requested": ["Waits for your approval", true],
  "automation.authorised": ["Auto-pay authorised", true],
};
const auditCheck = (type: string, reasonCode?: string): FlowCheck => {
  const [label, ok] = AUDITS[type] ?? [type, !/denied|fail|reject|block|pause|mismatch|invalid|error/i.test(type)];
  return { label, ok, ...(reasonCode ? { detail: reasonCode } : {}) };
};

/** Keeps a record well under the chat server's 1 MB limit when a tool returns a lot (document facts). */
const MAX_RESULT = 50_000;
/** Past this, long texts in the model bodies are cut (the /turns limit is 1 MB). */
const MAX_RECORD = 900_000;

const guardName = (name: string) => name.replace(/(Input|Output)?Guardrail$/, "").replace(/([a-z])([A-Z])/g, "$1 $2") || name;

/** Keeps each message and tool list once per turn: every model call resends the whole conversation. */
function makePool() {
  const items: unknown[] = [];
  const index = new Map<string, number>();
  const add = (value: unknown): number => {
    const key = JSON.stringify(value);
    let i = index.get(key);
    if (i === undefined) {
      i = items.push(value) - 1;
      index.set(key, i);
    }
    return i;
  };
  return { items, add };
}
type Pool = ReturnType<typeof makePool>;

type ModelCall = Extract<ServerEvent, { type: "model_call" }>;
function exchangeOf(c: ModelCall, pool: Pool): ModelExchange | null {
  const req = c.request as { messages?: unknown[]; tools?: unknown[]; params?: unknown } | undefined;
  if (!req || typeof req !== "object" || !("messages" in req)) return null;
  return {
    purpose: c.purpose,
    ms: Math.round(c.duration_ms),
    stopReason: c.stop_reason,
    tokens: [c.usage.input_tokens, c.usage.output_tokens],
    messages: (req.messages ?? []).map(pool.add),
    tools: req.tools?.length ? pool.add(req.tools) : null,
    params: req.params ?? null,
    response: c.response ?? null,
  };
}

function stepNodes(step: Extract<TraceEvent, { kind: "step" }>, pool: Pool): FlowNode[] {
  const r: ChatStep = step.response;
  const events: ServerEvent[] = r.events ?? [];
  const guards = (stage: "input" | "output"): FlowNode[] => {
    const checks = events.flatMap((e) =>
      e.type === "guardrail" && e.stage === stage && e.outcome !== "not_run"
        ? [
            {
              label: guardName(e.guardrail),
              ok: e.outcome === "passed",
              ...(e.reason ? { detail: e.reason } : {}),
              ...(e.duration_ms !== undefined ? { ms: Math.round(e.duration_ms) } : {}),
            },
          ]
        : [],
    );
    return checks.length ? [{ at: step.at, kind: "guardrails", stage, checks }] : [];
  };
  const modelCalls = events.filter((e): e is ModelCall => e.type === "model_call");
  // The routing call gets its own box; the model box is the answer (and any retry of it).
  const routing = modelCalls.filter((c) => c.purpose === "route");
  const calls = modelCalls.filter((c) => c.purpose !== "route");
  const outputBlocked = events.some((e) => e.type === "guardrail" && e.stage === "output" && e.outcome !== "passed" && e.outcome !== "not_run");
  const asked = r.decision.action === "tool_call";
  // Page-written calls carry real values: their masked arguments are on the tool nodes, and no bodies are kept.
  const bodies = (c: ModelCall): ModelExchange[] => {
    const kept = r.blocked || step.pageWritten ? null : exchangeOf(c, pool);
    return kept ? [kept] : [];
  };
  const exchanges = calls.flatMap(bodies);
  const route: FlowNode[] = routing.map((c) => {
    const kept = bodies(c);
    return {
      at: step.at,
      kind: "route",
      ms: Math.round(c.duration_ms),
      tokens: [c.usage.input_tokens, c.usage.output_tokens],
      picked: c.route?.skills ?? [],
      usable: c.route?.usable ?? true,
      ...(kept.length ? { exchanges: kept } : {}),
    };
  });
  const skills = calls.at(-1)?.skills;
  const model: FlowNode[] =
    calls.length || step.pageWritten || (!r.blocked && !events.length)
      ? [
          {
            at: step.at,
            kind: "model",
            request: step.request,
            ...(r.request_id != null ? { serverRequest: r.request_id } : {}),
            roundTripMs: Math.round(step.roundTripMs),
            toolChoice: step.toolChoice,
            ...(r.stop_reason ? { stopReason: r.stop_reason } : {}),
            ...(exchanges.length ? { exchanges } : {}),
            pageWritten: !!step.pageWritten,
            calls: calls.length,
            local: r.fallback === "local",
            ms: Math.round(calls.reduce((t, c) => t + c.duration_ms, 0)),
            tokens: [calls.reduce((t, c) => t + c.usage.input_tokens, 0), calls.reduce((t, c) => t + c.usage.output_tokens, 0)],
            warnings: calls.flatMap((c) => c.warnings),
            inner: calls.flatMap((c) => c.inner ?? []),
            reply: asked || outputBlocked ? null : (r.decision.content ?? null),
            toolCalls: asked
              ? r.decision.tool_calls.map((c) => ({
                  name: c.name,
                  args: step.pageWritten ? "" : c.arguments,
                }))
              : [],
            ...(skills ? { skills } : {}),
          },
        ]
      : [];
  return [...guards("input"), ...route, ...model, ...guards("output")];
}

/** Cuts every string longer than `max` inside `value`, counting the cuts. */
function cutStrings(value: unknown, max: number, count: { n: number }): unknown {
  if (typeof value === "string") {
    if (value.length <= max) return value;
    count.n++;
    return `${value.slice(0, max)}… (cut: ${value.length} characters)`;
  }
  if (Array.isArray(value)) return value.map((v) => cutStrings(v, max, count));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutStrings(v, max, count)]));
  return value;
}

/** Keeps the record under the /turns limit: cuts long texts in the bodies, then drops the bodies. */
function fit(record: TurnRecord): TurnRecord {
  if (JSON.stringify(record).length <= MAX_RECORD) return record;
  for (const max of [8000, 2000, 400]) {
    const count = { n: 0 };
    const nodes = record.nodes.map((n) =>
      (n.kind === "model" || n.kind === "route") && n.exchanges
        ? { ...n, exchanges: n.exchanges.map((x) => ({ ...x, response: cutStrings(x.response, max, count) })) }
        : n,
    );
    const next = { ...record, nodes, pool: cutStrings(record.pool, max, count) as unknown[], cut: count.n };
    if (JSON.stringify(next).length <= MAX_RECORD) return next;
  }
  const bare = { ...record, nodes: record.nodes.map((n) => (n.kind === "model" || n.kind === "route" ? { ...n, exchanges: undefined } : n)), cut: -1 };
  delete bare.pool;
  return JSON.parse(JSON.stringify(bare)) as TurnRecord;
}

/** Groups one turn's trace into flowchart nodes, in order, and says what ended it. */
export function buildTurnRecord(events: readonly FlowEvent[], at: number): TurnRecord | null {
  if (!events.length) return null;
  const nodes: FlowNode[] = [];
  let audits: FlowCheck[] = [];
  let judges: FlowJudge[] = [];
  let lastStep: Extract<TraceEvent, { kind: "step" }> | null = null;
  let end: TurnEnd | null = null;
  let localFirst = false;
  let timing: Timing | undefined;
  let durationMs = 0;
  const pool = makePool();
  for (const e of events) {
    switch (e.kind) {
      case "prompt":
        nodes.push({ at: e.at, kind: "prompt", original: e.original, text: e.sent, masked: e.masked });
        break;
      case "step": {
        // The chat server masks private values; in debug mode it says what the model read (`model_saw`, newest last).
        const prompt = nodes.find((n): n is Extract<FlowNode, { kind: "prompt" }> => n.kind === "prompt");
        const saw = e.response.model_saw?.at(-1);
        if (prompt && prompt.masked === null && prompt.text !== null && saw !== undefined) {
          prompt.text = saw;
          prompt.masked = [...saw.matchAll(MASKED)].map((m) => (m[1] ?? m[2]) as string);
        }
        lastStep = e;
        nodes.push(...stepNodes(e, pool));
        break;
      }
      case "audit":
        audits.push(auditCheck(e.type, e.reasonCode));
        break;
      case "judge": {
        // Made inside the tool call that ends next: kept on that tool, like its audits.
        const j: JudgeTrace = {
          ms: e.ms,
          request: e.request,
          ...(e.answer ? { answer: e.answer } : {}),
          ...(e.error !== undefined ? { error: e.error } : {}),
          ...(e.call ? { call: e.call } : {}),
          ...(e.payments ? { payments: e.payments } : {}),
        };
        judges.push({ ...j, decision: traceDecision(j) });
        break;
      }
      case "tool": {
        const tool: FlowTool = {
          ...(e.by ? { by: e.by } : {}),
          name: e.name,
          args: e.args ?? "",
          ...(e.toModel === undefined ? {} : { toModel: e.toModel.length > MAX_RESULT ? `${e.toModel.slice(0, MAX_RESULT)}… (cut at ${MAX_RESULT} characters)` : e.toModel }),
          ok: e.ok,
          ms: e.durationMs,
          checks: audits,
          ...(judges.length ? { judge: judges } : {}),
          ...(e.errorCode ? { code: e.errorCode, layer: layerOf(e.errorCode) } : {}),
          ...(e.message ? { message: e.message } : {}),
          ...(e.proposalId ? { proposalId: e.proposalId } : {}),
          ...(e.walletRequestId ? { walletRequestId: e.walletRequestId } : {}),
        };
        audits = [];
        judges = [];
        const last = nodes.at(-1);
        if (last?.kind === "tools") last.calls.push(tool);
        else nodes.push({ at: e.at, kind: "tools", calls: [tool] });
        break;
      }
      case "loop":
        if (!e.check) {
          nodes.push({ at: e.at, kind: "note", detail: e.message });
          break;
        }
        nodes.push({ at: e.at, kind: "check", name: e.check, detail: e.message, stops: !!e.stops });
        if (e.check === "Local first") localFirst = true;
        if (e.stops) end = { how: "check", by: e.check, detail: e.message };
        break;
      case "turn_end":
        durationMs = e.durationMs;
        timing = { model: e.modelMs, guardrail: e.guardrailMs, tool: e.toolMs, other: e.otherMs };
        if (e.stopped) end = { how: "stopped", by: "Stopped by you" };
        break;
      case "error":
        end = { how: "error", by: "Error", detail: e.message };
        break;
    }
  }
  if (!end && lastStep?.response.blocked) {
    const g = (lastStep.response.events ?? []).find((x) => x.type === "guardrail" && (x.outcome === "blocked" || x.outcome === "crashed"));
    end =
      g?.type === "guardrail"
        ? {
            how: "blocked",
            by: `Blocked by ${g.stage} guardrail: ${guardName(g.guardrail)}`,
            ...(g.reason ? { detail: g.reason } : {}),
          }
        : {
            how: "blocked",
            by: "Blocked",
            ...(lastStep.response.blocked_reason ? { detail: lastStep.response.blocked_reason } : {}),
          };
  }
  // Like the saved chat, a blocked turn keeps no copy of what was typed, and no model bodies: they may hold a secret.
  if (end?.how === "blocked") {
    for (const n of nodes) {
      if (n.kind === "prompt") delete n.original;
      if (n.kind === "model" || n.kind === "route") delete n.exchanges;
      // The judge was shown the user's messages (typed and pasted) and the payment with real values: dropped like the model bodies.
      if (n.kind === "tools")
        for (const c of n.calls)
          if (c.judge)
            c.judge = c.judge.map((j) => ({
              ms: j.ms,
              decision: j.decision,
              request: "proposal" in j.request ? { messages: [], proposal: { recipient: "(withheld)", amount: "(withheld)" } } : { messages: [], withdraw: "(withheld)" },
              ...(j.answer ? { answer: j.answer } : {}),
              ...(j.error !== undefined ? { error: j.error } : {}),
              ...(j.payments ? { payments: j.payments.map((p) => ({ request: { messages: [], proposal: { recipient: "(withheld)", amount: "(withheld)" } }, ...(p.answer ? { answer: p.answer } : {}) })) } : {}),
            }));
    }
    return { at, durationMs, ...(timing ? { timing } : {}), nodes, end, withheld: true };
  }
  end ??= localFirst && !lastStep ? { how: "local", by: "Handled on this device" } : { how: "answered", by: "Model answered" };
  return fit({ at, durationMs, ...(timing ? { timing } : {}), nodes, end, ...(pool.items.length ? { pool: pool.items } : {}) });
}

export type TurnLog = {
  load(session: string): Promise<TurnRecord[]>;
  save(session: string, turn: TurnRecord): Promise<void>;
};

/** The chat server's /turns endpoint (debug mode only), with the same token as /chat. */
export function httpTurnLog(url: string, token: string, fetchImpl: typeof fetch = fetch): TurnLog {
  const at = (session: string) => `${url}?session=${encodeURIComponent(session)}`;
  const headers = { "X-Chat-Token": token };
  return {
    async load(session) {
      const response = await fetchImpl(at(session), { headers });
      // error-message-ok: caught by the chat model; never shown
      if (!response.ok) throw new Error(`turn log answered ${response.status}`);
      const body = (await response.json()) as { turns?: unknown };
      return Array.isArray(body.turns) ? (body.turns as TurnRecord[]) : [];
    },
    async save(session, turn) {
      const response = await fetchImpl(at(session), {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ turn }),
      });
      // error-message-ok: caught by the chat model; never shown
      if (!response.ok) throw new Error(`turn log answered ${response.status}`);
    },
  };
}

// ---- The Agent communication graph ----

export type FlowItemKind = "prompt" | "privacy" | "check" | "note" | "guardrails" | "route" | "model" | "tool" | "judge" | "end";
/** One box of the graph. `id` is "<turn>:<node>[:<tool>]" or "<turn>:end". */
export type FlowItem = {
  id: string;
  turn: number;
  kind: FlowItemKind;
  title: string;
  meta: string;
  summary: string;
  /** Something failed, was refused or warned. */
  issue: boolean;
  /** Lower-case text the search box looks in. */
  search: string;
  node?: FlowNode;
  tool?: FlowTool;
  judge?: FlowJudge;
};

export const seconds = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const CALLER = { model: "model", page: "page", device: "device" } as const;
const counted = (kinds: readonly string[]) =>
  Object.entries(kinds.reduce<Record<string, number>>((n, k) => ({ ...n, [k]: (n[k] ?? 0) + 1 }), {}))
    .map(([k, n]) => (n > 1 ? `${k} ×${n}` : k))
    .join(", ");

function item(turn: number, id: string, kind: FlowItemKind, title: string, meta: string, summary: string, issue: boolean, extra: Partial<FlowItem>, deep = ""): FlowItem {
  return { id, turn, kind, title, meta, summary, issue, search: `${title} ${meta} ${summary} ${deep}`.toLowerCase(), ...extra };
}

function judgeItem(t: number, id: string, node: FlowNode, tool: FlowTool, j: FlowJudge): FlowItem {
  const meta = `in ${tool.name}${j.payments ? ` · ${j.payments.length} payments` : ""} · ${seconds(j.call?.ms ?? j.ms)}${j.call ? ` · ${j.call.tokens[0]}→${j.call.tokens[1]} tok` : ""}`;
  const verdict = (a: JudgeAnswer | undefined) => (a ? `${a.verdict ?? "?"}${typeof a.asked_in_message === "number" ? `, message ${a.asked_in_message}` : ""}` : "could not run");
  const outcome = "withdraw" in j.request ? (j.decision === "card" ? "withdrawn" : "kept; the assistant asks") : j.decision === "card" ? "card" : "asked the user";
  // Several payments: each one's answer, then what code did with it.
  const summary = j.payments
    ? j.payments.map((p, i) => `${i + 1}: ${verdict(p.answer)} → ${judgeDecision(p) === "card" ? "card" : "asked"}`).join("; ")
    : `${verdict(j.answer)} → ${outcome}`;
  return item(t, id, "judge", "Intent judge", meta, summary, j.decision === "ask", { node, tool, judge: j }, `${j.call?.prompt ?? ""} ${j.call?.reply ?? ""} ${j.error ?? ""}`);
}

/** A turn as graph columns, left to right; a column of several boxes is calls made side by side. */
export function flowColumns(turn: TurnRecord, t: number): FlowItem[][] {
  const columns: FlowItem[][] = [];
  turn.nodes.forEach((node, i) => {
    const id = `${t}:${i}`;
    switch (node.kind) {
      case "prompt": {
        const original = node.original ?? node.text ?? "";
        columns.push([item(t, id, "prompt", "Your message", node.text === null ? "not sent to the model" : "", original, false, { node })]);
        if (node.masked && node.text !== null)
          columns.push([
            item(t, `${id}:p`, "privacy", "Privacy layer", `${node.masked.length} masked`, node.masked.length ? counted(node.masked) : "Nothing to mask", false, { node }, node.text),
          ]);
        break;
      }
      case "check":
        columns.push([item(t, id, "check", node.name, node.stops ? "stopped the turn" : "changed the request", node.detail, node.stops, { node })]);
        break;
      case "note":
        columns.push([item(t, id, "note", "Page note", "", node.detail, false, { node })]);
        break;
      case "guardrails": {
        const failed = node.checks.filter((c) => !c.ok);
        columns.push([
          item(
            t,
            id,
            "guardrails",
            node.stage === "input" ? "Input guardrails" : "Output guardrails",
            `${node.checks.length - failed.length}/${node.checks.length} passed`,
            failed.length ? failed.map((c) => `${c.label}${c.detail ? `: ${c.detail}` : ""}`).join("; ") : node.checks.map((c) => c.label).join(", "),
            failed.length > 0,
            { node },
          ),
        ]);
        break;
      }
      case "route": {
        // "none": a greeting or a general question, answered with only the always-loaded instructions.
        const summary = node.picked.length ? node.picked.join(", ") : node.usable ? "none needed" : "no usable answer: none loaded";
        columns.push([item(t, id, "route", "Choosing skills", `${seconds(node.ms)} · ${node.tokens[0]}→${node.tokens[1]} tok`, summary, !node.usable, { node })]);
        break;
      }
      case "model": {
        const retries = node.calls - 1; // a second call after an answer of the wrong shape, or with more skills
        const title = node.pageWritten ? "Page wrote the calls" : `Model call ${node.request}${retries > 0 ? ` (asked again ×${retries})` : ""}`;
        const meta = node.pageWritten ? "no model call" : `${seconds(node.ms)} · ${node.tokens[0]}→${node.tokens[1]} tok`;
        const summary = node.toolCalls.length ? `→ ${node.toolCalls.map((c) => c.name).join(", ")}` : (node.reply ?? "(no reply shown)");
        const issue = node.warnings.length > 0 || !!node.inner?.some((s) => s.error) || node.local;
        columns.push([item(t, id, "model", title, meta, summary, issue, { node }, `${node.reply ?? ""} ${node.toolCalls.map((c) => c.args).join(" ")}`)]);
        break;
      }
      case "tools":
        columns.push(
          node.calls.map((tool, k) =>
            item(
              t,
              `${id}:${k}`,
              "tool",
              tool.name,
              `${tool.by ? `${CALLER[tool.by]} · ` : ""}${seconds(tool.ms)}`,
              tool.ok ? (tool.toModel ?? "Ran; result not sent to the model") : `Refused by ${tool.layer}: ${tool.code}`,
              !tool.ok || tool.checks.some((c) => !c.ok),
              { node, tool },
              `${tool.args} ${tool.message ?? ""}`,
            ),
          ),
        );
        {
          // intent-v13's judge calls, made inside those tools: a box each, right after them.
          const judged = node.calls.flatMap((tool, k) => (tool.judge ?? []).map((j, n) => judgeItem(t, `${id}:${k}:j${n}`, node, tool, j)));
          if (judged.length) columns.push(judged);
        }
        break;
    }
  });
  const e = turn.end;
  columns.push([item(t, `${t}:end`, "end", e.by, seconds(turn.durationMs), e.detail ?? "", e.how !== "answered" && e.how !== "local", {})]);
  return columns;
}
