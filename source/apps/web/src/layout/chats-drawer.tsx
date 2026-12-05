import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { FIELD_CLASS } from "@/components/ui/field";
import { timeAgo } from "@/lib/format";
import { cx } from "@/lib/utils";
import type { ChatSummary } from "@/features/sessions/lib/chat-store";
import { useChanges, useServices } from "@/providers/services-provider";

type ChatsDrawerProps = {
  open: boolean;
  chatId: string | null;
  onClose: () => void;
  onNewChat: () => void;
  onOpenChat: (id: string) => void;
  onRenameChat: (id: string, title: string) => void;
  onDeleteChat: (id: string) => void;
};

const ROW_ACTION = "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100";

/** A saved chat: opens it, and renames or deletes it. Deleting asks first, in place. */
function ChatRow({ session: s, current, onOpen, onRename, onDelete }: { session: ChatSummary; current: boolean; onOpen: () => void; onRename: (title: string) => void; onDelete: () => void }) {
  const [mode, setMode] = useState<"idle" | "renaming" | "deleting">("idle");
  const finished = useRef(false);

  if (mode === "renaming") {
    // Enter or Esc unmounts the field, which may also fire its blur: act only once.
    const done = (title: string | null) => {
      if (finished.current) return;
      finished.current = true;
      if (title !== null && title.trim() && title.trim() !== s.title) onRename(title);
      setMode("idle");
    };
    return (
      <form
        className="flex items-center gap-1 py-1"
        onSubmit={(e) => {
          e.preventDefault();
          done(new FormData(e.currentTarget).get("title") as string);
        }}
      >
        <input
          name="title"
          aria-label="Chat name"
          defaultValue={s.title}
          maxLength={60}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => done(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              done(null);
            }
          }}
          className={cx(FIELD_CLASS, "min-h-10 flex-1")}
        />
        <Button label="Save name" icon="check" variant="ghost" iconOnly type="submit" data-rename-save={s.id} onMouseDown={(e) => e.preventDefault()} />
      </form>
    );
  }

  if (mode === "deleting") {
    return (
      <div role="group" aria-label={`Delete ${s.title}?`} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setMode("idle"))} className="grid gap-2.5 rounded-2xl bg-coral-soft px-3.5 py-3">
        <p className="truncate">
          Delete <span className="font-semibold">{s.title}</span>? It is removed from this computer and cannot be brought back.
        </p>
        <div className="flex gap-2">
          <Button label="Delete" size="sm" variant="danger" data-delete-yes={s.id} autoFocus onClick={onDelete} />
          <Button label="Cancel" size="sm" variant="ghost" onClick={() => setMode("idle")} />
        </div>
      </div>
    );
  }

  return (
    <div className={cx("group flex items-center rounded-2xl transition-colors hover:bg-well", current && "bg-well")}>
      <button type="button" data-open={s.id} aria-current={current || undefined} onClick={onOpen} className="grid min-w-0 flex-1 px-3 py-2.5 text-left">
        <span className="truncate font-medium">{s.title}</span>
        <span className="text-[13.5px] text-ink-3">{timeAgo(s.updatedAt)}</span>
      </button>
      <Button
        label="Rename this chat"
        icon="pencil"
        variant="ghost"
        iconOnly
        data-rename={s.id}
        onClick={() => {
          finished.current = false;
          setMode("renaming");
        }}
        className={ROW_ACTION}
      />
      <Button label="Delete this chat" icon="trash" variant="ghost" iconOnly data-delete={s.id} onClick={() => setMode("deleting")} className={cx("mr-1", ROW_ACTION)} />
    </div>
  );
}

/** Saved chats, from the left edge. Its contents exist only while it is open. */
export function ChatsDrawer({ open, chatId, onClose, onNewChat, onOpenChat, onRenameChat, onDeleteChat }: ChatsDrawerProps) {
  const { sessions } = useServices();
  useChanges(sessions.changes);
  const ref = useRef<HTMLDialogElement>(null);
  const saved = sessions.store.list();

  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog?.open) dialog?.showModal();
    else if (!open && dialog?.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-label="Chats"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className="drawer m-0 h-dvh max-h-none w-[340px] max-w-[88vw] bg-sheet p-0 text-ink shadow-float"
    >
      {open && (
        <nav aria-label="Chats" className="grid h-full grid-rows-[auto_auto_1fr] gap-3.5 px-[18px] py-[22px]">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-[20px] font-semibold tracking-[-0.015em]">Chats</h2>
            <Button label="Close" icon="x" variant="ghost" iconOnly onClick={onClose} />
          </div>
          <Button id="new-chat" label="New chat" icon="newChat" onClick={onNewChat} className="w-full" />
          <div id="session-list" className="grid content-start gap-0.5 overflow-y-auto [scrollbar-width:thin]">
            {saved.length === 0 && <EmptyState title="No saved chats" compact />}
            {saved.map((s) => (
              <ChatRow key={s.id} session={s} current={s.id === chatId} onOpen={() => onOpenChat(s.id)} onRename={(title) => onRenameChat(s.id, title)} onDelete={() => onDeleteChat(s.id)} />
            ))}
          </div>
        </nav>
      )}
    </dialog>
  );
}
