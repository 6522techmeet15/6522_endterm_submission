import { useEffect, useId, useRef, type ReactNode } from "react";
import { cx } from "@/lib/utils";
import { Button } from "./button";

const SIZES = {
  sm: "w-[min(440px,calc(100vw-32px))]",
  md: "w-[min(480px,calc(100vw-32px))]",
  lg: "w-[min(720px,calc(100vw-32px))]",
} as const;

type DialogProps = {
  open: boolean;
  /** Called for the close button and Esc; the parent decides whether to close. */
  onClose: () => void;
  title: string;
  subtitle?: string;
  /** false: the title names the dialog for screen readers only (the content leads with its own headline). */
  showTitle?: boolean;
  /** Shown before the close button, e.g. where a queue stands. */
  aside?: ReactNode;
  closeLabel?: string;
  /** data-action on the close button (whassup-world clicks "approval-later"). */
  closeAction?: string;
  size?: keyof typeof SIZES;
  id?: string;
  children: ReactNode;
};

export function Dialog({ open, onClose, title, subtitle, showTitle = true, aside, closeLabel = "Close", closeAction, size = "sm", id, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog?.open) dialog?.showModal();
    else if (!open && dialog?.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      id={id}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className={cx("m-auto max-h-[calc(100dvh-48px)] overflow-auto rounded-[30px] bg-sheet p-0 text-ink shadow-float [scrollbar-width:none]", SIZES[size])}
    >
      <DialogHeader {...{ titleId, title, subtitle, showTitle, aside, closeLabel, closeAction, onClose }} />
      {children}
    </dialog>
  );
}

type HeaderProps = {
  titleId: string;
  title: string;
  subtitle?: string | undefined;
  showTitle?: boolean;
  aside?: ReactNode;
  closeLabel?: string;
  closeAction?: string | undefined;
  onClose: () => void;
};

/** The title row of a dialog, or of a card that stands in for one (the approval deck). */
export function DialogHeader({ titleId, title, subtitle, showTitle = true, aside, closeLabel = "Close", closeAction, onClose }: HeaderProps) {
  return (
    <div className="flex min-h-10 items-center justify-between gap-3 px-[26px] pt-[22px]">
      <div className={showTitle ? "grid gap-1" : "contents"}>
        <h2 id={titleId} className={showTitle ? "font-display text-[20px]/6 font-semibold tracking-[-0.015em]" : "sr-only"}>
          {title}
        </h2>
        {subtitle && <p className="text-[14px] text-ink-3">{subtitle}</p>}
      </div>
      {aside}
      <Button label={closeLabel} icon="x" variant="ghost" iconOnly data-action={closeAction} onClick={onClose} />
    </div>
  );
}
