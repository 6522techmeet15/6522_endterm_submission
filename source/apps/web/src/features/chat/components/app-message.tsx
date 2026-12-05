import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { cx } from "@/lib/utils";

/**
 * A message the app writes itself (trusted): it never looks like the model's text, which is plain text on
 * the page. A note sits on a jade ground with the shield; a slip (a card that waits for the user) is raised.
 */
export function AppMessage({
  label = "ETHPS",
  error,
  slip,
  className,
  actions,
  children,
}: {
  label?: string;
  error?: boolean;
  slip?: boolean;
  className?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={cx(
        "msg-system flex items-start gap-3 self-stretch text-[14.5px] text-ink",
        slip ? "rounded-[20px] bg-sheet py-3.5 pr-3.5 pl-4 shadow-float" : "rounded-2xl px-4 py-3",
        !slip && (error ? "bg-coral-soft" : "bg-jade-soft"),
        className,
      )}
    >
      <span className={cx("mt-px", error ? "text-coral" : "text-jade")}>
        <Icon name={error ? "alertFill" : "shieldFill"} />
      </span>
      <div className="msg-system-body flex min-w-0 flex-1 flex-wrap items-center justify-between gap-3">
        {label ? (
          <p className="min-w-0 flex-1">
            <strong className="font-semibold">{label}</strong> {children}
          </p>
        ) : (
          children
        )}
        {actions}
      </div>
    </div>
  );
}
