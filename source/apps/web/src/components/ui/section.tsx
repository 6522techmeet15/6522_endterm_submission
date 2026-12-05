import type { ReactNode } from "react";
import { cx } from "@/lib/utils";

/** A titled part of a page; its title names the region for screen readers. */
export function Section({
  title,
  description,
  count,
  countTone = "neutral",
  actions,
  className,
  children,
}: {
  title: string;
  description?: string;
  count?: number;
  /** "caution" when the counted items wait for the user; otherwise a plain grey count. */
  countTone?: "neutral" | "caution";
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cx("grid gap-3", className)} aria-label={title}>
      <div className="flex items-end justify-between gap-3">
        <div className="grid gap-1">
          <h3 className="flex items-center gap-2 font-display text-[19px]/6 font-semibold tracking-[-0.01em]">
            {title}
            {count !== undefined && count > 0 && <span className={cx("rounded-full px-2 text-[13px]/5 font-semibold", countTone === "caution" ? "bg-amber-soft text-amber" : "bg-well text-ink-2")}>{count}</span>}
          </h3>
          {description && <p className="max-w-[60ch] text-[14px] text-ink-3">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** The title at the top of a page, with what belongs beside it. */
export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-4">
      <h1 className="font-display text-[34px]/[1.1] font-semibold tracking-[-0.025em]">{title}</h1>
      {children}
    </header>
  );
}
