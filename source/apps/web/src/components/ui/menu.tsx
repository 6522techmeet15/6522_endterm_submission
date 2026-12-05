import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { cx } from "@/lib/utils";
import { Button } from "./button";

export type MenuItem = {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** data-* hooks the test harness reads, e.g. { "data-contacts": "rename" }. */
  hooks?: Record<`data-${string}`, string>;
};

/** A "…" button with a short list of actions; `label` names the button ("More for Rahul"). */
export function Menu({ label, items, className }: { label: string; items: readonly MenuItem[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
    const outside = (e: MouseEvent) => ref.current?.contains(e.target as Node) || setOpen(false);
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      ref.current?.querySelector<HTMLButtonElement>("[aria-haspopup]")?.focus();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(at + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
  };

  return (
    <div ref={ref} className={cx("relative", className)} onKeyDown={keys}>
      <Button label={label} icon="more" variant="ghost" iconOnly aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)} />
      {open && (
        <div id={id} role="menu" aria-label={label} className="absolute top-full right-0 z-30 mt-1 grid animate-rise w-max min-w-[180px] gap-px rounded-[18px] bg-sheet p-2 shadow-float">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              className={cx("rounded-[10px] px-2.5 py-2 text-left text-[14.5px] enabled:hover:bg-well disabled:opacity-35", item.danger ? "text-coral" : "text-ink-2 enabled:hover:text-ink")}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              {...item.hooks}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
