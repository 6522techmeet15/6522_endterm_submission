import { Fragment, type ReactNode } from "react";
import { cx } from "@/lib/utils";

export type KeyValue = { label: string; value: ReactNode; mono?: boolean };

// Rows stay <dt>/<dd> pairs: the whassup-world harness reads card fields that way.
export function KeyValues({ rows }: { rows: readonly KeyValue[] }) {
  return (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-2.5 text-[14.5px]">
      {rows.map((r) => (
        <Fragment key={r.label}>
          <dt className="text-ink-3">{r.label}</dt>
          <dd className={cx("[overflow-wrap:anywhere]", r.mono && "text-[13.5px] tracking-[0.01em]")}>{r.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
