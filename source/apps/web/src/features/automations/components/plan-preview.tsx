import type { ReactNode } from "react";
import { KeyValues } from "@/components/ui/key-values";
import { cx } from "@/lib/utils";

const DASH = <span className="text-ink-3">—</span>;

/** A plan the user can read before anything is asked: a drawing, the values, and the most it can ever pay. */
export function Preview({ drawing, rows, most }: { drawing: ReactNode; rows: { label: string; value: ReactNode | null }[]; most: ReactNode | null }) {
  return (
    <aside aria-label="What MetaMask will be asked" className="grid content-start gap-3.5 rounded-2xl bg-well px-4 py-3.5">
      <p className="text-[14px] font-semibold">What MetaMask will be asked</p>
      {drawing}
      <KeyValues rows={rows.map((r) => ({ label: r.label, value: r.value ?? DASH }))} />
      <p className={cx("text-[14px]", most ? "font-medium text-ink" : "text-ink-3")}>{most ?? "Fill in the form to see the most this can pay."}</p>
    </aside>
  );
}

/** Payments on a line: one dot per payment (at most 12 drawn), from start to end. */
export function Timeline({ count, start, end }: { count: number; start: string; end: string | null }) {
  const shown = Math.min(count, 12);
  const xs = shown === 0 ? [] : shown === 1 ? [224] : Array.from({ length: shown }, (_, i) => 16 + (i * 208) / (shown - 1));
  return (
    <div className="grid gap-1">
      <svg viewBox="0 0 240 20" className="h-5 w-full" fill="none" aria-hidden="true">
        <path d="M4 10h232" className="stroke-ink-3" strokeWidth={1.5} strokeDasharray={count ? undefined : "2 4"} />
        <path d="M4 4v12" className="stroke-ink-3" strokeWidth={1.5} />
        {xs.map((x) => (
          <circle key={x} cx={x} cy="10" r={shown > 8 ? 3 : 4.5} className="fill-jade" />
        ))}
      </svg>
      <div className="flex justify-between gap-2 text-[13px] text-ink-3">
        <span>{start}</span>
        <span>{count > 12 ? `${count} payments · ` : ""}{end ?? "end date"}</span>
      </div>
    </div>
  );
}
