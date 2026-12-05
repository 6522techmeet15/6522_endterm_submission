import type { ReactNode } from "react";
import { cx, type Tone } from "@/lib/utils";
import { Icon, type IconName } from "./icon";

const TONES: Record<Tone, { box: string; color: string; icon: IconName }> = {
  neutral: { box: "bg-well", color: "text-ink-2", icon: "info" },
  accent: { box: "bg-jade-soft", color: "text-jade", icon: "info" },
  positive: { box: "bg-jade-soft", color: "text-jade", icon: "checkFill" },
  caution: { box: "bg-amber-soft", color: "text-amber", icon: "alertFill" },
  negative: { box: "bg-coral-soft", color: "text-coral", icon: "xFill" },
};

type CalloutProps = {
  tone: Tone;
  title: string;
  body?: string;
  /** Lines of text, or richer rows (an empty string is left out). */
  items?: readonly ReactNode[];
  actions?: ReactNode;
  /** Announced to screen readers when it appears (warnings and errors). */
  alert?: boolean;
};

// "callout" and "callout-list" are read by the whassup-world harness.
export function Callout({ tone, title, body, items = [], actions, alert }: CalloutProps) {
  const t = TONES[tone];
  const list = items.filter((i) => i !== "" && i != null);
  return (
    <div className={cx("callout grid grid-cols-[20px_minmax(0,1fr)] gap-3 rounded-2xl px-4 py-3.5 text-[14.5px]", t.box)} role={alert ? "alert" : undefined}>
      <span className={cx("mt-0.5", t.color)} aria-hidden="true">
        <Icon name={t.icon} />
      </span>
      <div className="grid min-w-0 gap-1">
        <p className={cx("font-semibold", tone === "negative" ? "text-coral" : "text-ink")}>{title}</p>
        {body && <p className="text-ink-2">{body}</p>}
        {list.length > 0 && (
          <ul className="callout-list mt-1 grid gap-1 text-ink-2">
            {list.map((item, i) => (
              <li key={i} className="relative pl-4 [overflow-wrap:anywhere] before:absolute before:top-[10px] before:left-1 before:size-1 before:rounded-full before:bg-current before:opacity-60">
                {item}
              </li>
            ))}
          </ul>
        )}
        {actions && <div className="mt-2 flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}

export type Message = { tone: "ok" | "error"; text: string } | null;

/** The one-line result under a form or button ("Saved…", or what went wrong). */
export function StatusMessage({ message, id }: { message: Message; id?: string }) {
  return (
    <p id={id} role="status" data-tone={message?.tone} className={cx("min-h-5 text-[13.5px]", message?.tone === "error" ? "text-coral" : "text-jade")}>
      {message?.text}
    </p>
  );
}
