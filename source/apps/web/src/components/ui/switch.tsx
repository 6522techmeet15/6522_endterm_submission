import type { ButtonHTMLAttributes } from "react";
import { cx } from "@/lib/utils";

/** An on/off switch; `label` is its accessible name. */
export function Switch({ on, label, className, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "role"> & { on: boolean; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={cx("relative h-7 w-12 shrink-0 rounded-full transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-35", on ? "bg-jade" : "bg-well", className)}
      {...rest}
    >
      <span className={cx("absolute top-[3px] left-[3px] size-[22px] rounded-full bg-sheet shadow-[0_1px_3px_rgb(0_0_0/0.2)] transition-transform duration-200 ease-out", on && "translate-x-5")} />
    </button>
  );
}
