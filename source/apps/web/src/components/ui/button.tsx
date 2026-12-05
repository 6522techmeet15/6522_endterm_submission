import { useState, type ButtonHTMLAttributes } from "react";
import { cx } from "@/lib/utils";
import { Icon, type IconName } from "./icon";

const VARIANTS = {
  primary: "bg-action text-on-action",
  secondary: "bg-well text-ink enabled:hover:bg-hair",
  ghost: "bg-transparent text-ink-2 enabled:hover:bg-well enabled:hover:text-ink",
  caution: "bg-amber-soft text-amber enabled:hover:bg-amber/20",
  danger: "bg-coral text-white",
} as const;

const SIZES = { sm: "h-9 px-4 text-[14px]", md: "h-11 px-5 text-[15px]", lg: "h-[54px] px-6 text-[16px]" } as const;

export type ButtonVariant = keyof typeof VARIANTS;
export type ButtonSize = keyof typeof SIZES;

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
  /** The text, or for an icon-only button its accessible name. */
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  iconOnly?: boolean;
};

const BASE =
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium no-underline transition duration-150 ease-out enabled:active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-35";

/** The button look, for a link that acts as one. */
export const buttonClass = (variant: ButtonVariant = "secondary", size: ButtonSize = "md") => cx(BASE, VARIANTS[variant], SIZES[size]);

export function Button({ label, variant = "secondary", size = "md", icon, iconOnly, className, type = "button", ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(BASE, VARIANTS[variant], iconOnly ? "size-10 p-0" : SIZES[size], className)}
      {...(iconOnly ? { "aria-label": label, title: label } : {})}
      {...rest}
    >
      {icon && <Icon name={icon} className={size === "sm" && !iconOnly ? "size-[18px] shrink-0" : "size-5 shrink-0"} />}
      {!iconOnly && <span>{label}</span>}
    </button>
  );
}

/** A button that asks once more, in place, before it acts. */
export function ConfirmButton({ label, question, onConfirm, disabled }: { label: string; question: string; onConfirm: () => void; disabled?: boolean }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button label={label} size="sm" variant="ghost" disabled={disabled} onClick={() => setAsking(true)} />;
  return (
    <span className="inline-flex flex-wrap items-center gap-2 rounded-2xl bg-amber-soft py-1 pr-1 pl-3 text-[14px] text-ink">
      {question}
      <Button
        label={`Yes, ${label.toLowerCase()}`}
        size="sm"
        variant="primary"
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      />
      <Button label="Cancel" size="sm" variant="ghost" onClick={() => setAsking(false)} />
    </span>
  );
}

/** Copies `value`; its tooltip then says whether that worked. */
export function CopyButton({ value, onCopied, ...rest }: Omit<ButtonProps, "icon" | "onClick"> & { value: string; onCopied?: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <Button
      icon="copy"
      variant="ghost"
      {...rest}
      title={copied === null ? rest.label : copied ? "Copied" : "Copy failed"}
      onClick={() => {
        // Called before the copy finishes: a claim link may be out once the button was pressed.
        onCopied?.();
        void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => setCopied(false));
      }}
    />
  );
}
