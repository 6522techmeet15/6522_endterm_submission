import { cx } from "@/lib/utils";

/** A few mutually exclusive choices in one pill (Now / On a date / Repeat). */
export function Segmented<T extends string>({ label, options, value, onChange }: { label: string; options: readonly (readonly [T, string])[]; value: T; onChange: (value: T) => void }) {
  return (
    <div role="group" aria-label={label} className="inline-flex gap-0.5 justify-self-start rounded-full bg-well p-1">
      {options.map(([id, text]) => (
        <button
          key={id}
          type="button"
          aria-pressed={value === id}
          data-choice={id}
          onClick={() => onChange(id)}
          className={cx("h-9 rounded-full px-4 text-[14px] font-medium text-ink-2 transition-colors hover:text-ink", value === id && "bg-sheet text-ink shadow-lift")}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
