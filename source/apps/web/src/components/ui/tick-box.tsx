import type { InputHTMLAttributes } from "react";
import { cx } from "@/lib/utils";
import { Icon } from "./icon";

/** A value the user must check themselves: amber until ticked, then jade. Extra attributes (data-*) go on the checkbox. */
export function TickBox({ text, checked, onTick, ...rest }: { text: string; checked: boolean; onTick: (checked: boolean) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "checked" | "onChange">) {
  return (
    <label className={cx("flex cursor-pointer items-center gap-3 rounded-2xl px-3.5 py-3 transition-colors", checked ? "bg-jade-soft" : "bg-amber-soft")}>
      <input type="checkbox" checked={checked} onChange={(e) => onTick(e.target.checked)} className="peer sr-only" {...rest} />
      <span className={cx("grid size-6 shrink-0 place-items-center rounded-full border-2 transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-jade", checked ? "border-jade bg-jade text-white" : "border-amber text-transparent")}>
        <Icon name="check" className="size-3.5" />
      </span>
      <span>{text}</span>
    </label>
  );
}
