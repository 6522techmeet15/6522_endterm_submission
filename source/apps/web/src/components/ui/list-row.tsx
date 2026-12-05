import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "@/lib/utils";

export type RowParts = {
  /** An Orb or a Mark. */
  lead: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  /** Right-aligned: an amount, with a quieter line under it. */
  value?: ReactNode;
  valueSub?: ReactNode;
  /** After the value: a badge or a button. */
  end?: ReactNode;
  titleClassName?: string | undefined;
};

const ROW = "flex min-w-0 items-center gap-3.5 rounded-[18px] p-3";

function Line({ lead, title, sub, value, valueSub, end, titleClassName }: RowParts) {
  return (
    <>
      {lead}
      <span className="grid min-w-0 flex-1 gap-px">
        <span className={cx("truncate font-medium", titleClassName)}>{title}</span>
        {sub && <span className="truncate text-[13.5px] text-ink-3">{sub}</span>}
      </span>
      {(value || valueSub) && (
        <span className="shrink-0 text-right font-medium whitespace-nowrap">
          {value}
          {valueSub && <span className="block text-[13px] font-normal text-ink-3">{valueSub}</span>}
        </span>
      )}
      {end}
    </>
  );
}

/** One line of a list on the page ground: a mark, what it is, and its amount on the right. */
export function ListRow({ lead, title, sub, value, valueSub, end, titleClassName, className, ...rest }: RowParts & Omit<HTMLAttributes<HTMLDivElement>, "title">) {
  return (
    <div className={cx("-mx-3", ROW, className)} {...rest}>
      <Line {...{ lead, title, sub, value, valueSub, end, titleClassName }} />
    </div>
  );
}

/** A row that opens in place to show its full card. Extra attributes (id, data-*) go on the <details>. */
export function ExpandRow({ lead, title, sub, value, valueSub, end, titleClassName, className, children, ...rest }: RowParts & Omit<HTMLAttributes<HTMLElement>, "title"> & { children: ReactNode }) {
  return (
    <details className={cx("group -mx-3 overflow-hidden rounded-[18px] transition-colors duration-150 open:bg-sheet", className)} {...rest}>
      <summary className={cx(ROW, "cursor-pointer list-none focus-visible:-outline-offset-2 transition-colors duration-150 hover:bg-well/70 group-open:hover:bg-transparent [&::-webkit-details-marker]:hidden")}>
        <Line {...{ lead, title, sub, value, valueSub, end, titleClassName }} />
      </summary>
      <div className="grid gap-5 px-5 pt-2 pb-6">{children}</div>
    </details>
  );
}

/** The rows of one group, close together. */
export function Rows({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("grid gap-0.5 [&>*]:animate-rise", className)}>{children}</div>;
}
