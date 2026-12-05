import type { ReactNode } from "react";
import { cx } from "@/lib/utils";

export function EmptyState({ title, body, actions, compact }: { title: string; body?: string; actions?: ReactNode; compact?: boolean }) {
  return (
    <div className={cx("grid gap-1", compact ? "py-1" : "py-6")}>
      <p className={cx("font-medium", compact ? "text-[14px]" : "text-[16px]")}>{title}</p>
      {body && <p className="text-ink-3">{body}</p>}
      {actions && <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}
