import { cx, type Step, type StepStatus } from "@/lib/utils";

const STATUS: Record<StepStatus, { className: string; text: string }> = {
  done: { className: "text-ink-2 before:bg-jade", text: "done" },
  current: { className: "font-medium text-ink before:bg-ink", text: "now" },
  failed: { className: "text-coral before:bg-coral", text: "stopped" },
  todo: { className: "text-ink-3 before:bg-hair", text: "not yet" },
};

export function Stepper({ steps, label = "Progress" }: { steps: readonly Step[]; label?: string }) {
  return (
    <ol className="grid grid-cols-4 gap-2" aria-label={label}>
      {steps.map((s) => (
        <li key={s.label} className={cx("grid gap-1.5 text-[13px] before:h-1 before:rounded-full", STATUS[s.status].className)} aria-current={s.status === "current" ? "step" : undefined}>
          <span>
            {s.label}
            <span className="sr-only"> ({STATUS[s.status].text})</span>
          </span>
        </li>
      ))}
    </ol>
  );
}
