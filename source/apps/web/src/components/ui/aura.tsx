import { cx } from "@/lib/utils";

const TONES = {
  safe: ["bg-aura-a", "bg-aura-b", "bg-aura-c"],
  caution: ["bg-aura-warn-a", "bg-aura-warn-b", "bg-aura-warn-c"],
  stop: ["bg-aura-stop-a", "bg-aura-stop-b", "bg-aura-stop-c"],
} as const;

/**
 * The soft light behind an amount: the page's one decoration, and its hue is the safety state (caution
 * when the user must check something, stop when it was blocked). Put it first in a `relative isolate` parent.
 */
export function Aura({ tone = "safe", className }: { tone?: keyof typeof TONES; className?: string }) {
  const [a, b, c] = TONES[tone];
  return (
    <div aria-hidden="true" className={cx("pointer-events-none absolute -inset-x-20 -inset-y-10 -z-10 animate-bloom opacity-55 blur-[46px]", className)}>
      <i className={cx("absolute top-[12%] left-[14%] h-[70%] w-[48%] animate-drift rounded-full", a)} />
      <i className={cx("absolute top-[20%] left-[44%] h-[64%] w-[42%] animate-drift rounded-full [animation-delay:-6s] [animation-duration:21s]", b)} />
      <i className={cx("absolute top-[40%] left-[32%] h-[50%] w-[30%] animate-drift rounded-full [animation-delay:-11s] [animation-duration:27s]", c)} />
    </div>
  );
}
