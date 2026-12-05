import { cx } from "@/lib/utils";
import { useChanges, useServices } from "@/providers/services-provider";
import type { View } from "@/layout/top-bar";

const VIEWS = [
  ["chat", "Chat", ""],
  ["debug", "Agent", " communication"],
] as const;

/** Debug mode only: switches between the chat and what was sent to the model for it. */
export function ViewToggle({ view, onView }: { view: View; onView: (view: View) => void }) {
  const { debug } = useServices();
  useChanges(debug.changes);
  if (!debug.enabled) return null;
  return (
    <div role="group" aria-label="Chat view" className="flex rounded-full bg-well p-1 text-[14px]">
      {VIEWS.map(([id, label, more]) => (
        <button
          key={id}
          type="button"
          aria-label={label + more}
          aria-pressed={view === id}
          onClick={() => onView(id)}
          className={cx("rounded-full px-3 py-1 whitespace-nowrap text-ink-2 hover:text-ink", view === id && "bg-sheet font-medium text-ink shadow-lift")}
        >
          {label}
          {more && <span className="max-xl:hidden">{more}</span>}
        </button>
      ))}
    </div>
  );
}
