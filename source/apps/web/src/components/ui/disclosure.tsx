import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icon";

/**
 * A summary line that opens its content. The chevron follows its own <details> only (`details[open]>&`), not
 * `group-open`, which also matches an open Disclosure around it and turned a closed inner one's chevron up.
 */
export function Disclosure({ summary, aside, children, open }: { summary: string; aside?: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details className="group" open={open}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-2 text-[14px]/5 text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden after:order-1 after:box-content after:size-1.5 after:-translate-y-0.5 after:rotate-45 after:border-r-[1.5px] after:border-b-[1.5px] after:border-current after:transition-transform after:duration-150 [details[open]>&]:after:translate-y-0.5 [details[open]>&]:after:-rotate-135">
        {summary}
        {/* After the chevron; a click on it (an info button) does not open or close the section. */}
        {aside && (
          <span className="order-2 inline-flex" onClick={(e) => e.preventDefault()}>
            {aside}
          </span>
        )}
      </summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

/** The green line that says the checks passed; Details opens the list and everything else. */
export function SafeDisclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group rounded-2xl bg-jade-soft">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 px-4 py-3.5 [&::-webkit-details-marker]:hidden">
        <Icon name="shieldFill" className="size-[22px] shrink-0 text-jade" />
        <span className="flex-1 font-semibold">{title}</span>
        <span className="inline-flex items-center gap-1 text-[14px] text-ink-2">
          Details
          <Icon name="caretDown" className="size-4 transition-transform group-open:rotate-180" />
        </span>
      </summary>
      <div className="grid gap-4 px-4 pb-4 pl-12">{children}</div>
    </details>
  );
}
