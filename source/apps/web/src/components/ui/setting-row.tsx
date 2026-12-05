import { useId, type HTMLAttributes, type ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { cx } from "@/lib/utils";

/**
 * A titled group of settings: rows on the page ground, a hairline between them. The icon gives each group a
 * shape to find it by; `stop` tints it coral, for the group whose actions stop everything.
 */
export function SettingGroup({ title, id, icon, stop, children }: { title: string; id?: string; icon?: IconName; stop?: boolean; children: ReactNode }) {
  const titleId = useId();
  return (
    <section id={id} aria-labelledby={titleId} className="grid content-start">
      <h2 id={titleId} className="mb-1 flex items-center gap-2.5 font-display text-[19px]/6 font-semibold tracking-[-0.01em]">
        {icon && (
          <span aria-hidden="true" className={cx("grid size-8 place-items-center rounded-full", stop ? "bg-coral-soft text-coral" : "bg-well text-ink-2")}>
            <Icon name={icon} className="size-[17px]" />
          </span>
        )}
        {title}
      </h2>
      <div className="grid [&>*+*]:border-t [&>*+*]:border-hair">{children}</div>
    </section>
  );
}

type SettingRowProps = Omit<HTMLAttributes<HTMLDivElement>, "title" | "children"> & {
  title: ReactNode;
  sub?: ReactNode;
  /** Before the title, e.g. an account's orb. */
  lead?: ReactNode;
  /** The controls, right-aligned. */
  children?: ReactNode;
  /** What opens under the row: a form, a confirmation, a result. */
  below?: ReactNode;
  /** Controls that wrap over several lines (chips) sit at the top. */
  top?: boolean;
};

/** One setting: what it is on the left, its control on the right, and what it opens underneath. */
export function SettingRow({ title, sub, lead, children, below, top, className, ...rest }: SettingRowProps) {
  return (
    <div className={cx("py-4", className)} {...rest}>
      <div className={cx("flex gap-3.5", top ? "items-start" : "items-center")}>
        {lead}
        <div className="grid min-w-0 flex-1 gap-px">
          <p className="font-[550]">{title}</p>
          {sub && <div className="text-[13.5px] text-ink-3">{sub}</div>}
        </div>
        {children && <div className="flex max-w-[65%] shrink-0 flex-wrap items-center justify-end gap-1.5">{children}</div>}
      </div>
      {below && <div className="mt-4 grid gap-4 empty:hidden">{below}</div>}
    </div>
  );
}
