import { cx, type Tone } from "@/lib/utils";

const TONES: Record<Tone, string> = {
  neutral: "bg-well text-ink-2",
  accent: "bg-jade-soft text-jade",
  positive: "bg-jade-soft text-jade",
  caution: "bg-amber-soft text-amber",
  negative: "bg-coral-soft text-coral",
};

// "badge" is read by the whassup-world harness.
export function Badge({ tone = "neutral", children }: { tone?: Tone; children: string }) {
  return <span className={cx("badge inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-[13px]/5 font-medium", TONES[tone])}>{children}</span>;
}
