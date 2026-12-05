import { useSyncExternalStore } from "react";
import { cx, type NoticeTone, type Toasts } from "@/lib/utils";
import { Button } from "./button";
import { Icon, type IconName } from "./icon";

const TONES: Record<NoticeTone, { color: string; icon: IconName }> = {
  info: { color: "text-jade", icon: "info" },
  warning: { color: "text-amber", icon: "alertFill" },
  error: { color: "text-coral", icon: "xFill" },
};

/** The app's notices at the top centre of the page, above everything; "toast" and data-tone are test hooks. */
export function ToastStack({ toasts }: { toasts: Toasts }) {
  useSyncExternalStore(toasts.changes.subscribe, toasts.changes.version);
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-0 top-4 z-50 flex flex-col items-center gap-2 px-4">
      {toasts.list().map((t) => (
        <div
          key={t.id}
          role={t.tone === "error" ? "alert" : "status"}
          data-tone={t.tone}
          className="toast pointer-events-auto grid w-full max-w-[520px] animate-rise grid-cols-[20px_minmax(0,1fr)_auto] items-start gap-3 rounded-2xl bg-sheet py-1 pr-1 pl-4 text-[14.5px] text-ink shadow-float"
        >
          <span className={cx("mt-2.5", TONES[t.tone].color)} aria-hidden="true">
            <Icon name={TONES[t.tone].icon} />
          </span>
          <p className="py-2 [overflow-wrap:anywhere]">{t.text}</p>
          <Button label="Close" icon="x" variant="ghost" iconOnly onClick={() => toasts.dismiss(t.id)} />
        </div>
      ))}
    </div>
  );
}
