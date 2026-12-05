import { Icon, type IconName } from "@/components/ui/icon";
import { cx, type Tone } from "@/lib/utils";
import { seconds, type FlowItem, type FlowItemKind, type TurnEnd, type TurnRecord } from "@/features/chat/lib/turn-flow";

export const BORDER: Record<Tone, string> = {
  neutral: "border-hair",
  accent: "border-jade/30",
  positive: "border-jade/30",
  caution: "border-amber/30",
  negative: "border-coral/30",
};
export const TEXT: Record<Tone, string> = {
  neutral: "text-ink-2",
  accent: "text-jade",
  positive: "text-jade",
  caution: "text-amber",
  negative: "text-coral",
};
const END: Record<TurnEnd["how"], [Tone, IconName]> = {
  answered: ["positive", "check"],
  local: ["accent", "shield"],
  stopped: ["neutral", "stop"],
  blocked: ["negative", "ban"],
  check: ["negative", "ban"],
  error: ["negative", "alert"],
};
const KIND: Record<Exclude<FlowItemKind, "end">, [Tone, IconName]> = {
  prompt: ["neutral", "send"],
  privacy: ["accent", "eye"],
  check: ["caution", "shield"],
  note: ["neutral", "info"],
  guardrails: ["neutral", "shield"],
  route: ["accent", "search"],
  model: ["accent", "network"],
  tool: ["positive", "layers"],
  judge: ["accent", "target"],
};

/** The tone and icon a box is drawn with. */
export function look(it: FlowItem, turn: TurnRecord): [Tone, IconName] {
  if (it.kind === "end") return END[turn.end.how];
  const [tone, icon] = KIND[it.kind];
  if (it.kind === "check" && it.issue) return ["negative", "ban"];
  // A model call that warned, or a judge whose answer means asking the user, is worth a look, not an error.
  return [it.issue ? (it.kind === "model" || it.kind === "route" || (it.kind === "judge" && !it.judge?.error) ? "caution" : "negative") : tone, icon];
}

const Connector = ({ fan }: { fan: "none" | "out" | "in" }) => (
  <div className="relative flex w-7 shrink-0 items-center self-stretch" aria-hidden="true">
    <div className="h-px w-full bg-hair" />
    <div className="absolute right-0 size-1.5 rotate-45 border-t border-r border-hair" />
    {fan !== "none" && <div className={cx("absolute inset-y-3 w-px bg-hair", fan === "out" ? "right-0" : "left-0")} />}
  </div>
);

function Card({ it, turn, selected, dim, onSelect }: { it: FlowItem; turn: TurnRecord; selected: boolean; dim: boolean; onSelect: (id: string) => void }) {
  const [tone, icon] = look(it, turn);
  return (
    <button
      type="button"
      data-id={it.id}
      data-kind={it.kind}
      aria-pressed={selected}
      onClick={() => onSelect(it.id)}
      className={cx(
        "grid w-48 shrink-0 gap-1 rounded-lg border bg-sheet px-2.5 py-2 text-left transition-[opacity,box-shadow,border-color] duration-150 hover:border-ink-3 focus-visible:outline-none",
        BORDER[tone],
        it.issue && tone === "negative" && "bg-coral-soft",
        it.kind === "end" && "rounded-full",
        selected && "ring-2 ring-jade ring-offset-2 ring-offset-sheet",
        dim && "opacity-30",
      )}
    >
      <span className="flex items-center gap-1.5">
        <Icon name={icon} className={cx("size-3.5 shrink-0", TEXT[tone])} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{it.title}</span>
      </span>
      {it.meta && <span className="truncate text-[11px] text-ink-3">{it.meta}</span>}
      {it.summary && <span className="line-clamp-2 text-xs text-ink-2 [overflow-wrap:anywhere]">{it.summary}</span>}
    </button>
  );
}

function TimeBar({ timing, total }: { timing: NonNullable<TurnRecord["timing"]>; total: number }) {
  const parts: [number, string, string][] = [
    [timing.model, "fill-jade", "model"],
    [timing.guardrail, "fill-amber", "guardrails"],
    [timing.tool, "fill-jade", "tools"],
    [timing.other, "fill-hair", "other"],
  ];
  let x = 0;
  return (
    <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-2">
      <svg viewBox="0 0 100 2" preserveAspectRatio="none" className="h-1.5 min-w-24 flex-1 rounded-full bg-well" aria-hidden="true">
        {parts.map(([ms, fill, label]) => {
          const w = total ? (ms / total) * 100 : 0;
          const rect = <rect key={label} x={x} width={w} height="2" className={fill} />;
          x += w;
          return rect;
        })}
      </svg>
      <span className="text-[11px] text-ink-3">{parts.map(([ms, , l]) => `${l} ${seconds(ms)}`).join(" · ")}</span>
    </div>
  );
}

/** Splits a turn's columns into rows, one per model step; the first row also holds the message. */
function rounds(columns: FlowItem[][]): FlowItem[][][] {
  const rows: FlowItem[][][] = [[]];
  columns.forEach((col, c) => {
    const it = col[0]!;
    const prev = columns[c - 1]?.[0];
    const isInputGuard = (x: FlowItem | undefined) => x?.kind === "guardrails" && x.node?.kind === "guardrails" && x.node.stage === "input";
    // A step starts at its input guardrails, else at its routing call, else at its model call.
    const startsStep =
      isInputGuard(it) || (it.kind === "route" && !isInputGuard(prev)) || (it.kind === "model" && !isInputGuard(prev) && prev?.kind !== "route");
    if (startsStep && rows.at(-1)!.some((x) => x[0]!.kind === "model")) rows.push([]);
    rows.at(-1)!.push(col);
  });
  return rows;
}

/** One turn as a left-to-right graph: each column is a step, a tall column is calls made side by side. */
export function TurnFlow({
  n,
  turn,
  columns,
  selected,
  isDim,
  onSelect,
}: {
  n: number;
  turn: TurnRecord;
  columns: FlowItem[][];
  selected: string | null;
  isDim: (it: FlowItem) => boolean;
  onSelect: (id: string) => void;
}) {
  const [tone, icon] = END[turn.end.how];
  return (
    <section className="turn grid gap-2 rounded-xl border border-hair bg-sheet p-3" data-end={turn.end.how} aria-label={`Turn ${n}`}>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button type="button" onClick={() => onSelect(`${n - 1}:turn`)} className={cx("font-medium hover:underline", selected === `${n - 1}:turn` && "text-jade")}>
          Turn {n}
        </button>
        <span className={cx("flex items-center gap-1 text-xs", TEXT[tone])}>
          <Icon name={icon} className="size-3" />
          {turn.end.how}
        </span>
        <span className="text-xs text-ink-3">
          {new Date(turn.at).toLocaleTimeString(undefined, { hour12: false })} · {seconds(turn.durationMs)}
          {turn.withheld && " · bodies withheld (blocked)"}
          {!!turn.cut && " · long texts cut"}
        </span>
        {turn.timing && <TimeBar timing={turn.timing} total={turn.durationMs} />}
      </header>
      {/* One row per round of the agent loop (guardrails, model, tools), so a whole turn is in view without sideways scrolling. */}
      <ol className="grid gap-3">
        {rounds(columns).map((row, r) => (
          <li key={r} className="flex gap-2">
            <span className="w-12 shrink-0 pt-2 text-[11px] text-ink-3">Round {r + 1}</span>
            <ol className="flex min-w-0 flex-1 flex-wrap items-center gap-y-3">
              {row.map((col, c) => (
                <li key={c} className="flex items-center self-stretch">
                  {c > 0 && <Connector fan={col.length > 1 ? "out" : (row[c - 1]?.length ?? 1) > 1 ? "in" : "none"} />}
                  <div className="grid content-center gap-2">
                    {col.map((it) => (
                      <Card key={it.id} it={it} turn={turn} selected={selected === it.id} dim={isDim(it)} onSelect={onSelect} />
                    ))}
                  </div>
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ol>
    </section>
  );
}
