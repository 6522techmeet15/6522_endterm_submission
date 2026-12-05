import type { ReactNode, SelectHTMLAttributes } from "react";
import { Icon } from "./icon";

const PILL = "h-11 max-w-44 cursor-pointer appearance-none truncate rounded-full bg-sheet pr-9 pl-4 font-medium shadow-lift outline-none focus-visible:ring-2 focus-visible:ring-jade";

/** A select drawn as a pill, with its own caret: the asset next to a big amount. */
export function PillSelect({ label, children, ...rest }: { label: string; children: ReactNode } & Omit<SelectHTMLAttributes<HTMLSelectElement>, "className" | "children">) {
  return (
    <span className="relative inline-flex shrink-0">
      <select aria-label={label} className={PILL} {...rest}>
        {children}
      </select>
      <Icon name="caretDown" className="pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 text-ink-3" />
    </span>
  );
}
