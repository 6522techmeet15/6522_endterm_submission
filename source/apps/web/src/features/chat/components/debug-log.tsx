import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { EmptyState } from "@/components/ui/empty-state";
import { cx } from "@/lib/utils";
import { useChat } from "@/providers/services-provider";
import { flowColumns, seconds, type FlowItem } from "@/features/chat/lib/turn-flow";
import { FlowInspector } from "./flow-inspector";
import { BackgroundView } from "./background-view";
import { NetworkView, usePolling } from "./network-view";
import { TurnFlow } from "./turn-flow";

const FILTERS = {
  all: "All",
  model: "Model calls",
  tool: "Tools",
  guard: "Guardrails & checks",
  issue: "Problems",
} as const;
type Filter = keyof typeof FILTERS;

const matches = (it: FlowItem, f: Filter) =>
  f === "all" ||
  it.kind === "end" ||
  (f === "model" && (it.kind === "route" || it.kind === "model" || it.kind === "judge")) ||
  (f === "tool" && it.kind === "tool") ||
  (f === "guard" && (it.kind === "guardrails" || it.kind === "check" || it.kind === "privacy")) ||
  (f === "issue" && it.issue);

/** For the team, in debug mode only: the open chat's turns as graphs, kept in .ethps-local/turns. Click a box for everything about it. */
export function DebugLog() {
  const chat = useChat();
  const id = chat.session.id;
  useEffect(() => void chat.loadTurns(), [chat, id]);
  usePolling();
  // The selection belongs to the chat it was made in: opening another chat clears it.
  const [pick, setPick] = useState<{ chat: string; id: string } | null>(null);
  const selected = pick?.chat === id ? pick.id : null;
  const setSelected = (box: string | null) => setPick(box === null ? null : { chat: id, id: box });
  const [filter, setFilter] = useState<Filter>("all");
  const [view, setView] = useState<"turns" | "network" | "background">("turns");
  const [query, setQuery] = useState("");

  const turns = chat.turns;
  const graphs = useMemo(() => turns.map((t, i) => flowColumns(t, i)), [turns]);
  const items = useMemo(() => graphs.flatMap((cols) => cols.flat()), [graphs]);
  const q = query.trim().toLowerCase();
  const isDim = (it: FlowItem) => !matches(it, filter) || (!!q && !it.search.includes(q));
  const hits = q ? items.filter((it) => it.kind !== "end" && it.search.includes(q)).length : 0;

  const stats = useMemo(() => {
    let model = 0;
    let tools = 0;
    let tin = 0;
    let tout = 0;
    for (const t of turns)
      for (const n of t.nodes) {
        if (n.kind === "model" && !n.pageWritten) {
          model += n.calls;
          tin += n.tokens[0];
          tout += n.tokens[1];
        }
        if (n.kind === "route") {
          model += 1;
          tin += n.tokens[0];
          tout += n.tokens[1];
        }
        if (n.kind === "tools") {
          tools += n.calls.length;
          // intent-v13's judge calls are model calls too, made from inside the tools.
          for (const j of n.calls.flatMap((c) => c.judge ?? [])) {
            if (!j.call) continue;
            model += 1;
            tin += j.call.tokens[0];
            tout += j.call.tokens[1];
          }
        }
      }
    return [
      ["turns", turns.length],
      ["model calls", model],
      ["tool calls", tools],
      ["tokens", `${tin}→${tout}`],
      ["problems", items.filter((it) => it.issue).length],
      ["time", seconds(turns.reduce((s, t) => s + t.durationMs, 0))],
    ] as const;
  }, [turns, items]);

  const turnSel = selected?.endsWith(":turn") ? Number(selected.split(":")[0]) : null;
  const current = turnSel !== null ? { ...graphs[turnSel]!.at(-1)![0]!, id: `${turnSel}:turn` } : (items.find((it) => it.id === selected) ?? null);

  // Arrow keys walk the graph: left/right along a turn, up/down between side-by-side calls, then turns.
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") return setSelected(null);
    if (!selected || !current || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    const cols = graphs[current.turn]!;
    const c = cols.findIndex((col) => col.some((it) => it.id === current.id));
    const r = Math.max(0, cols[c]?.findIndex((it) => it.id === current.id) ?? 0);
    let next: FlowItem | undefined;
    if (e.key === "ArrowLeft") next = cols[c - 1]?.[0];
    if (e.key === "ArrowRight") next = cols[c + 1]?.[0] ?? cols[0]?.[0];
    if (e.key === "ArrowUp") next = cols[c]?.[r - 1] ?? graphs[current.turn - 1]?.[0]?.[0];
    if (e.key === "ArrowDown") next = cols[c]?.[r + 1] ?? graphs[current.turn + 1]?.[0]?.[0];
    if (!next) return;
    e.preventDefault();
    setSelected(next.id);
    document.querySelector(`[data-id="${next.id}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const switcher = (
    <div role="tablist" aria-label="What to show" className="flex gap-1 rounded-lg bg-well p-0.5">
      {(["turns", "network", "background"] as const).map((v) => (
        <button
          key={v}
          type="button"
          role="tab"
          aria-selected={view === v}
          onClick={() => setView(v)}
          className={cx("rounded-md px-3 py-1 text-[13px]", view === v ? "bg-sheet text-ink shadow-sm" : "text-ink-2 hover:text-ink")}
        >
          {{ turns: "Turns", network: "Network", background: "Background" }[v]}
        </button>
      ))}
    </div>
  );
  if (view === "background")
    return (
      <main id="debug-panel" className="flex min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-hair px-4 py-3">
          <h2 className="text-lg font-medium">Agent communication</h2>
          {switcher}
          <p className="text-[13px] text-ink-2">What runs outside a chat turn, and what each transaction did on chain.</p>
        </header>
        <BackgroundView />
      </main>
    );
  if (view === "network")
    return (
      <main id="debug-panel" className="flex min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-hair px-4 py-3">
          <h2 className="text-lg font-medium">Agent communication</h2>
          {switcher}
          <p className="text-[13px] text-ink-2">Every request between the page, the wallet, the servers on this computer and the outside, with exact bodies.</p>
        </header>
        <NetworkView />
      </main>
    );
  return (
    <main id="debug-panel" className="flex min-h-0 flex-1 flex-col lg:flex-row" onKeyDown={onKey}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="grid shrink-0 gap-3 border-b border-hair px-4 py-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="text-lg font-medium">Agent communication</h2>
            {switcher}
            <p className="text-[13px] text-ink-2">{chat.session.title}</p>
            <dl className="ml-auto flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {stats.map(([k, v]) => (
                <div key={k} className="flex gap-1">
                  <dt className="text-ink-3">{k}</dt>
                  <dd className={cx("font-medium tabular-nums", k === "problems" && Number(v) > 0 && "text-coral")}>{v}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div role="radiogroup" aria-label="Show" className="flex flex-wrap gap-1 rounded-lg bg-well p-0.5">
              {(Object.keys(FILTERS) as Filter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={filter === f}
                  onClick={() => setFilter(f)}
                  className={cx("rounded-md px-2.5 py-1 text-xs", filter === f ? "bg-sheet text-ink shadow-sm" : "text-ink-2 hover:text-ink")}
                >
                  {FILTERS[f]}
                </button>
              ))}
            </div>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search messages, prompts, arguments, results…"
              aria-label="Search the turns"
              className="h-8 min-w-48 flex-1 rounded-lg border border-hair bg-ground px-3 text-[13px] placeholder:text-ink-3 focus:border-ink-3 focus:outline-none"
            />
            {q && <span className="text-xs text-ink-3">{hits} match(es)</span>}
          </div>
        </header>
        <div id="debug-trace" className="grid min-h-0 flex-1 content-start gap-3 overflow-auto p-4">
          {turns.length ? (
            turns.map((t, i) => <TurnFlow key={i} n={i + 1} turn={t} columns={graphs[i]!} selected={selected} isDim={isDim} onSelect={setSelected} />)
          ) : (
            <EmptyState title="No turns recorded for this chat" body="Turns are recorded while debug mode is on. Send a message to see its flow." />
          )}
          {turns.length > 0 && <p className="text-xs text-ink-3">Click a box for its details. Arrow keys move between boxes, Esc closes.</p>}
        </div>
      </div>
      {current && (
        <div className="max-h-[55vh] min-h-0 shrink-0 overflow-auto border-t border-hair bg-ground lg:max-h-none lg:w-[clamp(360px,38vw,560px)] lg:border-t-0 lg:border-l">
          <FlowInspector key={current.id} it={current} turn={turns[current.turn]!} onClose={() => setSelected(null)} />
        </div>
      )}
    </main>
  );
}
