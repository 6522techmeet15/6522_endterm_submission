import { useState, type ReactNode } from "react";
import { Button, CopyButton } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { KeyValues, type KeyValue } from "@/components/ui/key-values";
import { cx } from "@/lib/utils";
import { judgeDecision, seconds, type FlowCheck, type FlowItem, type FlowJudge, type ModelExchange, type TurnRecord } from "@/features/chat/lib/turn-flow";
import { netLog } from "@/lib/net-log";
import { useChanges } from "@/providers/services-provider";
import { EntryDetails } from "./network-view";
import { look, TEXT } from "./turn-flow";

export const pretty = (v: unknown) => {
  if (typeof v !== "string") return JSON.stringify(v, null, 2);
  try {
    return JSON.stringify(JSON.parse(v), null, 2);
  } catch {
    return v;
  }
};

export const Code = ({ children, tall }: { children: string; tall?: boolean }) => (
  <pre className={cx("overflow-auto rounded-md bg-ground p-2.5 font-mono text-xs/5 whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]", tall ? "max-h-[60vh]" : "max-h-80")}>
    {children}
  </pre>
);

const Prose = ({ children }: { children: string }) => <p className="text-[13px] whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{children}</p>;

/** A titled block that opens and closes; `copy` adds a copy button. */
export function Section({ title, count, open = true, copy, children }: { title: string; count?: number; open?: boolean; copy?: string; children: ReactNode }) {
  return (
    <details open={open} className="group grid gap-2 border-t border-hair pt-3">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="size-1.5 -rotate-45 border-r-[1.5px] border-b-[1.5px] border-ink-3 transition-transform group-open:rotate-45" />
        <span className="flex-1">
          {title}
          {count !== undefined && <span className="ml-1.5 text-xs font-normal text-ink-3">{count}</span>}
        </span>
        {copy !== undefined && (
          // The click copies without also opening or closing the section.
          <span onClick={(e) => e.preventDefault()}>
            <CopyButton value={copy} label="Copy" size="sm" variant="ghost" />
          </span>
        )}
      </summary>
      <div className="mt-2 grid gap-2">{children}</div>
    </details>
  );
}

function Checks({ checks }: { checks: readonly FlowCheck[] }) {
  return (
    <ul className="grid gap-1">
      {checks.map((c, i) => (
        <li key={i} className={cx("flex items-start gap-2 rounded-md px-2 py-1 text-[13px]", c.ok ? "bg-well" : "bg-coral-soft text-coral")}>
          <Icon name={c.ok ? "check" : "x"} className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {c.label}
            {c.detail && <span className="text-ink-3"> · {c.detail}</span>}
          </span>
          {c.ms !== undefined && <span className="text-xs text-ink-3">{seconds(c.ms)}</span>}
        </li>
      ))}
    </ul>
  );
}

type Part = { type?: string; text?: string; name?: string; arguments?: string; content?: string; tool_call_id?: string; id?: string };
type Message = { role?: string; parts?: Part[] };
const ROLE: Record<string, string> = { system: "text-amber", user: "text-jade", assistant: "text-jade", tool: "text-ink-2" };

function PartView({ part }: { part: Part }) {
  switch (part.type) {
    case "text":
      return <Prose>{part.text ?? ""}</Prose>;
    case "reasoning":
      return <p className="text-xs whitespace-pre-wrap text-ink-3 italic [overflow-wrap:anywhere]">{part.text}</p>;
    case "tool_call":
      return (
        <div className="grid gap-1">
          <p className="font-mono text-xs text-jade">
            → {part.name} <span className="text-ink-3">{part.id}</span>
          </p>
          <Code>{pretty(part.arguments ?? "")}</Code>
        </div>
      );
    case "tool_result":
      return (
        <div className="grid gap-1">
          <p className="font-mono text-xs text-ink-3">← result for {part.tool_call_id}</p>
          <Code>{pretty(part.content ?? "")}</Code>
        </div>
      );
    default:
      return <Code>{pretty(part)}</Code>;
  }
}

function MessageView({ m, index }: { m: unknown; index: number }) {
  const msg = (m && typeof m === "object" ? m : {}) as Message;
  if (!Array.isArray(msg.parts)) return <Code>{pretty(m)}</Code>;
  return (
    <li className="grid gap-1.5 rounded-lg border border-hair bg-sheet p-2.5">
      <p className={cx("text-xs font-medium uppercase tracking-wide", ROLE[msg.role ?? ""] ?? "text-ink-3")}>
        {index + 1}. {msg.role}
      </p>
      {msg.parts.map((p, i) => (
        <PartView key={i} part={p} />
      ))}
    </li>
  );
}

const TABS = ["Messages", "System prompt", "Tools", "Params", "Response", "Raw"] as const;
type Tab = (typeof TABS)[number];

/** One model call's full request and response. Messages already sent by the previous call fold away. */
function ExchangeView({ x, prev, pool, k }: { x: ModelExchange; prev: ModelExchange | undefined; pool: readonly unknown[]; k: number }) {
  const [tab, setTab] = useState<Tab>("Messages");
  const messages = x.messages.map((i) => pool[i]);
  const system = messages.filter((m) => (m as Message | undefined)?.role === "system");
  const rest = messages.map((m, i) => [m, i] as const).filter(([m]) => (m as Message | undefined)?.role !== "system");
  const seen = new Set(prev?.messages ?? []);
  const earlier = rest.filter(([, i]) => seen.has(x.messages[i]!));
  const fresh = rest.filter(([, i]) => !seen.has(x.messages[i]!));
  const tools = (x.tools === null ? [] : (pool[x.tools] as { name?: string; description?: string; parameters?: unknown }[])) ?? [];
  const request = { messages, tools, params: x.params };
  return (
    <Section title={`Call ${k + 1}${x.purpose === "repair" ? " (repair)" : x.purpose === "route" ? " (choosing skills)" : ""}`} copy={pretty({ request, response: x.response })}>
      <p className="text-xs text-ink-3">
        {seconds(x.ms)} · {x.tokens[0]}→{x.tokens[1]} tokens · stop: {x.stopReason} · {messages.length} messages · {tools.length} tools
      </p>
      <div role="tablist" className="flex flex-wrap gap-1">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cx("rounded-md px-2 py-0.5 text-xs", tab === t ? "bg-jade-soft text-jade" : "text-ink-2 hover:bg-well")}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === "Messages" && (
        <>
          {earlier.length > 0 && (
            <details className="rounded-md border border-dashed border-hair p-2">
              <summary className="cursor-pointer text-xs text-ink-3">{earlier.length} message(s) the previous call also sent</summary>
              <ol className="mt-2 grid gap-2">
                {earlier.map(([m, i]) => (
                  <MessageView key={i} m={m} index={i} />
                ))}
              </ol>
            </details>
          )}
          <ol className="grid gap-2">
            {fresh.map(([m, i]) => (
              <MessageView key={i} m={m} index={i} />
            ))}
          </ol>
        </>
      )}
      {tab === "System prompt" && (system.length ? system.map((m, i) => <MessageView key={i} m={m} index={0} />) : <Prose>No system message.</Prose>)}
      {tab === "Tools" && (
        <ul className="grid gap-1.5">
          {tools.map((t, i) => (
            <li key={i}>
              <details className="rounded-md border border-hair bg-sheet p-2">
                <summary className="cursor-pointer font-mono text-xs text-jade">{t.name}</summary>
                <div className="mt-2 grid gap-1.5">
                  {t.description && <Prose>{t.description}</Prose>}
                  <Code>{pretty(t.parameters ?? {})}</Code>
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {tab === "Params" && <Code>{pretty(x.params)}</Code>}
      {tab === "Response" &&
        (Array.isArray((x.response as Message | null)?.parts) ? <MessageView m={{ role: "assistant", ...(x.response as object) }} index={messages.length} /> : <Code>{pretty(x.response)}</Code>)}
      {tab === "Raw" && <Code tall>{pretty({ request, response: x.response })}</Code>}
    </Section>
  );
}

/** The chat server's own HTTP requests for one /chat request: to the model provider (URL, IP, route, exact JSON). */
function WireCalls({ request }: { request: number }) {
  useChanges(netLog.changes);
  const calls = netLog.entries.filter((e) => e.source === "Chat server" && e.dir === "out" && e.request_id === request);
  if (!calls.length)
    return <p className="border-t border-hair pt-3 text-xs text-ink-3">Network: no requests from the chat server for this call yet (it keeps them in memory while it runs).</p>;
  return (
    <>
      {calls.map((e) => (
        <Section key={e.key} title={`Network: ${e.method} ${e.service}`} open={false}>
          <EntryDetails e={e} />
        </Section>
      ))}
    </>
  );
}

/** intent-v13's judge call: what it was shown, what it answered, and what code decided from that. */
function JudgeBody({ j, tool }: { j: FlowJudge; tool: string }) {
  const yesNo = (v: boolean | undefined) => (v === undefined ? "—" : v ? "yes" : "no");
  const decided = (d: FlowJudge["decision"]) => (d === "card" ? "card: the user asked for this payment" : "ask the user (Send / Don't send buttons)");
  // A call about several payments shows each one's answer; one payment shows its own.
  const payments = j.payments ?? [{ request: j.request, ...(j.answer ? { answer: j.answer } : {}) }];
  return (
    <>
      <KeyValues
        rows={[
          { label: "Made in", value: tool },
          { label: "Round trip", value: seconds(j.ms) },
          ...(j.call ? [{ label: "Model time", value: seconds(j.call.ms) }, { label: "Tokens", value: `${j.call.tokens[0]} in → ${j.call.tokens[1]} out` }, { label: "Stop", value: j.call.stopReason }] : []),
          ...(j.payments ? [] : [{ label: "Code decided", value: decided(j.decision) }]),
        ]}
      />
      {j.error && <p className="text-[13px] text-coral [overflow-wrap:anywhere]">The judge could not run: {j.error}</p>}
      {payments.map(({ request, answer: a }, i) =>
        a ? (
          <Section key={i} title={j.payments ? `Payment ${i + 1}` : "Answer"}>
            <KeyValues
              rows={[
                ...(j.payments ? [{ label: "Code decided", value: decided(judgeDecision({ request, answer: a })) }] : []),
                { label: "Verdict", value: a.verdict ?? "—" },
                { label: "Asked in message", value: a.asked_in_message == null ? "none" : String(a.asked_in_message) },
                { label: "Request type", value: a.request_type ?? "—" },
                { label: "Still wanted", value: yesNo(a.still_wanted) },
                { label: "Values match", value: yesNo(a.values_match) },
              ]}
            />
          </Section>
        ) : null,
      )}
      <Section title="What the page sent" copy={pretty(j.payments ? payments.map((p) => p.request) : j.request)} open={!j.call}>
        <Code>{j.request.messages.length ? pretty(j.payments ? payments.map((p) => p.request) : j.request) : "Withheld: the turn was blocked."}</Code>
      </Section>
      {j.call ? (
        <>
          <Section title="Prompt the model got" copy={j.call.prompt}>
            <Code>{j.call.prompt}</Code>
          </Section>
          <Section title="System prompt" copy={j.call.system} open={false}>
            <Code>{j.call.system}</Code>
          </Section>
          <Section title="Reply" copy={j.call.reply}>
            <Code>{pretty(j.call.reply)}</Code>
          </Section>
        </>
      ) : (
        <p className="border-t border-hair pt-3 text-xs text-ink-3">No model call recorded (the chat server was not in debug mode, or the call failed).</p>
      )}
    </>
  );
}

function Body({ it, turn }: { it: FlowItem; turn: TurnRecord }) {
  const node = it.node;
  if (it.kind === "judge" && it.judge) return <JudgeBody j={it.judge} tool={it.tool?.name ?? ""} />;
  if (it.kind === "end" || it.id.endsWith(":turn")) {
    const t = turn.timing;
    return (
      <>
        <KeyValues
          rows={[
            { label: "Ended", value: `${turn.end.how}: ${turn.end.by}` },
            { label: "Started", value: new Date(turn.at).toLocaleString(undefined, { hour12: false }) },
            { label: "Took", value: seconds(turn.durationMs) },
            ...(t ? [{ label: "Time", value: `model ${seconds(t.model)} · guardrails ${seconds(t.guardrail)} · tools ${seconds(t.tool)} · other ${seconds(t.other)}` }] : []),
            ...(turn.withheld ? [{ label: "Bodies", value: "Withheld: the turn was blocked, and they may hold what was blocked." }] : []),
            ...(turn.cut ? [{ label: "Cut", value: turn.cut < 0 ? "Bodies dropped: too large for the 1 MB turn log" : `${turn.cut} long text(s) cut to fit the 1 MB turn log` }] : []),
          ]}
        />
        {turn.end.detail && <Prose>{turn.end.detail}</Prose>}
      </>
    );
  }
  if (!node) return null;
  switch (node.kind) {
    case "prompt":
      return it.kind === "privacy" ? (
        <>
          <KeyValues rows={[{ label: "Masked", value: node.masked?.length ? node.masked.join(", ") : "nothing" }]} />
          <Section title="What the model got" copy={node.text ?? ""}>
            <Code>{node.text ?? ""}</Code>
          </Section>
        </>
      ) : (
        <>
          <Section title="As typed" copy={node.original ?? ""}>
            <Prose>{node.original ?? "(not kept)"}</Prose>
          </Section>
          <Section title="As sent to the model" open={node.text !== node.original}>
            <Prose>{node.text ?? "(nothing was sent)"}</Prose>
          </Section>
        </>
      );
    case "check":
    case "note":
      return <Code>{node.detail}</Code>;
    case "guardrails":
      return <Checks checks={node.checks} />;
    case "route": {
      const pool = turn.pool ?? [];
      return (
        <>
          <Prose>
            Before answering, the model is asked which skills (instructions and tools) this message needs. It reads only the user's messages and the assistant's questions between them, never tool results. Later steps for the same message reuse this answer.
          </Prose>
          <KeyValues
            rows={[
              { label: "Picked", value: node.picked.length ? node.picked.join(", ") : node.usable ? "none: the always-loaded instructions are enough" : "nothing usable, so none were loaded" },
              { label: "Took", value: seconds(node.ms) },
              { label: "Tokens", value: `${node.tokens[0]} in → ${node.tokens[1]} out` },
            ]}
          />
          {node.exchanges?.length ? (
            node.exchanges.map((x, k) => <ExchangeView key={k} x={x} prev={undefined} pool={pool} k={k} />)
          ) : (
            <p className="border-t border-hair pt-3 text-xs text-ink-3">{turn.withheld ? "Request and response withheld: the turn was blocked." : "No request body recorded."}</p>
          )}
        </>
      );
    }
    case "model": {
      const rows: KeyValue[] = [
        { label: "Request", value: `#${node.request}${node.serverRequest != null ? ` (server log #${node.serverRequest})` : ""}` },
        ...(node.roundTripMs !== undefined ? [{ label: "Round trip", value: seconds(node.roundTripMs) }] : []),
        { label: "Model time", value: `${seconds(node.ms)} in ${node.calls} call(s)` },
        { label: "Tokens", value: `${node.tokens[0]} in → ${node.tokens[1]} out` },
        ...(node.toolChoice ? [{ label: "Tool choice", value: node.toolChoice }] : []),
        ...(node.stopReason ? [{ label: "Stop", value: node.stopReason }] : []),
        ...(node.local ? [{ label: "Fallback", value: "The hosted model failed; the local model answered." }] : []),
      ];
      const pool = turn.pool ?? [];
      return (
        <>
          <KeyValues rows={rows} />
          {node.warnings.length > 0 && (
            <ul className="grid gap-1">
              {node.warnings.map((w, i) => (
                <li key={i} className="text-[13px] text-amber">
                  {w}
                </li>
              ))}
            </ul>
          )}
          {node.skills && (
            <Section title="Skills loaded" count={Object.keys(node.skills).length}>
              {Object.keys(node.skills).length ? (
                <ul className="grid gap-1">
                  {Object.entries(node.skills).map(([name, why]) => (
                    <li key={name} className="text-[13px] text-ink-2">
                      <span className="font-mono text-xs text-jade">{name}</span>: {why}
                    </li>
                  ))}
                </ul>
              ) : (
                <Prose>None: only the always-loaded instructions.</Prose>
              )}
            </Section>
          )}
          {node.reply !== null && (
            <Section title="Reply" copy={node.reply}>
              <Prose>{node.reply}</Prose>
            </Section>
          )}
          {node.toolCalls.length > 0 && (
            <Section title="Tool calls asked for" count={node.toolCalls.length}>
              {node.toolCalls.map((c, i) => (
                <div key={i} className="grid gap-1">
                  <p className="font-mono text-xs text-jade">{c.name}</p>
                  {c.args ? <Code>{pretty(c.args)}</Code> : <p className="text-xs text-ink-3">Arguments are on the tool box (written by the page).</p>}
                </div>
              ))}
            </Section>
          )}
          {!!node.inner?.length && (
            <Section title="Inside the model call" count={node.inner.length}>
              <ol className="grid gap-0.5 border-l border-hair pl-2 font-mono text-xs/5">
                {node.inner.map((s, i) => (
                  <li key={i} className={cx("whitespace-pre-wrap [overflow-wrap:anywhere]", s.error ? "text-amber" : "text-ink-3")}>
                    {{ thought: "thought:", call: "→ called", result: "← got", note: "•" }[s.kind]} {s.text}
                  </li>
                ))}
              </ol>
            </Section>
          )}
          {node.serverRequest != null && <WireCalls request={node.serverRequest} />}
          {node.exchanges?.length ? (
            node.exchanges.map((x, k) => <ExchangeView key={k} x={x} prev={node.exchanges![k - 1]} pool={pool} k={k} />)
          ) : (
            <p className="border-t border-hair pt-3 text-xs text-ink-3">
              {turn.withheld ? "Request and response withheld: the turn was blocked." : node.pageWritten ? "No model call: the page wrote these tool calls." : "No request body recorded (older record, or too large to keep)."}
            </p>
          )}
        </>
      );
    }
    case "tools": {
      const tool = it.tool!;
      return (
        <>
          <KeyValues
            rows={[
              { label: "Called by", value: tool.by ?? "model" },
              { label: "Took", value: seconds(tool.ms) },
              { label: "Outcome", value: tool.ok ? "Ran" : `Refused by ${tool.layer}: ${tool.code}` },
              ...(tool.proposalId ? [{ label: "Proposal", value: tool.proposalId, mono: true }] : []),
              ...(tool.walletRequestId ? [{ label: "Wallet request", value: tool.walletRequestId, mono: true }] : []),
            ]}
          />
          {tool.message && <Prose>{tool.message}</Prose>}
          {tool.checks.length > 0 && (
            <Section title="Intent and access layers" count={tool.checks.length}>
              <Checks checks={tool.checks} />
            </Section>
          )}
          <Section title="Arguments" copy={tool.args}>
            <Code>{tool.args ? pretty(tool.args) : "(none)"}</Code>
          </Section>
          <Section title={tool.toModel === undefined ? "Result (not sent to the model)" : "Result sent to the model"} copy={tool.toModel ?? ""}>
            <Code tall>{tool.toModel === undefined ? "—" : pretty(tool.toModel)}</Code>
          </Section>
        </>
      );
    }
  }
}

/** The details of the selected box. */
export function FlowInspector({ it, turn, onClose }: { it: FlowItem; turn: TurnRecord; onClose: () => void }) {
  const [tone, icon] = look(it, turn);
  return (
    <aside id="flow-inspector" aria-label="Details" className="grid content-start gap-3 overflow-auto p-4">
      <header className="flex items-start gap-2">
        <Icon name={icon} className={cx("mt-1 size-4 shrink-0", TEXT[tone])} />
        <div className="min-w-0 flex-1">
          <h3 className="font-medium [overflow-wrap:anywhere]">{it.id.endsWith(":turn") ? `Turn ${it.turn + 1}` : it.title}</h3>
          <p className="text-xs text-ink-3">
            Turn {it.turn + 1}
            {it.node?.at !== undefined && ` · at +${seconds(it.node.at)}`}
            {it.meta && ` · ${it.meta}`}
          </p>
        </div>
        <Button label="Close details" icon="x" variant="ghost" iconOnly onClick={onClose} />
      </header>
      <Body it={it} turn={turn} />
    </aside>
  );
}
