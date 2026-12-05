import { useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react";
import { Icon } from "@/components/ui/icon";
import { applyMention, isSendKey, matchContacts, mentionAt, type MentionQuery } from "@/features/chat/lib/composer";
import { shortAddress } from "@/lib/format";
import { cx } from "@/lib/utils";
import { attachmentIcon, MAX_ATTACHMENTS, PICTURE_TYPES, storedVerdict } from "@/features/documents/lib/documents";
import { useAutoGrow } from "@/features/chat/hooks/use-auto-grow";
import { ModelMenu } from "@/features/model-picker/components/model-menu";
import { useChanges, useChat, useServices } from "@/providers/services-provider";
import { InvoiceOptions, PAY_SOME_TEXT, payText } from "./invoice-options";
import { ModelNotes } from "./model-notes";
import { Verdict } from "./verdict";

const PLACEHOLDER = "Pay someone, or ask anything";
// The box grows with its text up to this height (px), then scrolls.
const MAX_HEIGHT = 200;
const TOO_MANY = `You can attach up to ${MAX_ATTACHMENTS} files to one message.`;

const isAttachable = (f: File) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf") || PICTURE_TYPES.includes(f.type);

type Props = {
  draft: string;
  onDraft: (text: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Home's box while the Chat tab's chat is still open: the model shown is the one a new chat starts on, not that chat's. */
  forNewChat?: boolean;
};

/** The chat box: Enter sends, Shift+Enter adds a line, Up/Down recall sent messages, "@" picks a saved contact, the clip attaches up to MAX_ATTACHMENTS PDFs or pictures, checked at once; they are the open chat's (ChatModel) and go with the next send. */
export function Composer({ draft, onDraft, inputRef, forNewChat = false }: Props) {
  const chat = useChat();
  const { addressBook, reader, mcp, models } = useServices();
  useChanges(models.changes);
  // A local model the chat moves to is loaded first: nothing is sent until it can answer.
  const loadingModel = models.loading !== null;
  const [mention, setMention] = useState<{ query: MentionQuery; active: number } | null>(null);
  // Said under the chips when files past MAX_ATTACHMENTS were left out.
  const [attachNote, setAttachNote] = useState("");
  // Where the @ was when Esc closed the list, so moving the caret does not reopen it.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  // While browsing the history: the chat, the entry shown, and the unsent draft (and what was pasted into it) to come back to.
  const recall = useRef<{ chat: string; at: number; saved: string; paste: { pasted: boolean; pastes: string[] } } | null>(null);
  const locked = chat.composerLocked;
  const contacts = addressBook.entries();
  const matches = mention ? matchContacts(contacts, mention.query.query) : [];

  useAutoGrow(inputRef, draft, MAX_HEIGHT);

  const updateMention = (text: string, input: HTMLTextAreaElement, dismissed = dismissedAt) => {
    const found = input.selectionStart === input.selectionEnd ? mentionAt(text, input.selectionStart) : null;
    if (!found || found.start === dismissed) return setMention(null);
    setMention((m) => ({ query: found, active: m?.query.start === found.start && m.query.query === found.query ? m.active : 0 }));
  };

  const pick = (index: number) => {
    const input = inputRef.current;
    const contact = matches[index];
    if (!input || !mention || !contact) return;
    const next = applyMention(draft, mention.query, input.selectionStart, contact.name);
    onDraft(next.text);
    setMention(null);
    requestAnimationFrame(() => {
      input.focus();
      input.setSelectionRange(next.caret, next.caret);
    });
  };

  // Pasted PDFs or pictures (screenshots) are attached like picked ones; pasted text marks the draft as outside content.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...e.clipboardData.files].filter(isAttachable);
    if (!pasted.length) return chat.markPasted(e.clipboardData.getData("text/plain"));
    e.preventDefault();
    if (reader.configured && !chat.busy) attach(pasted);
  };

  // The recall of another chat does not carry over.
  const browsing = () => (recall.current?.chat === chat.session.id ? recall.current : null);

  // Like a shell: Up shows the previous sent message of this chat, Down the next, and past the newest the
  // unsent draft. The box takes the shown message's pasted parts, so they never count as typed, and drops
  // them again when the user moves on.
  const step = (up: boolean, input: HTMLTextAreaElement): boolean => {
    const list = chat.sentMessages();
    const current = browsing();
    const at = current ? Math.min(current.at, list.length) : list.length;
    const next = at + (up ? -1 : 1);
    if (next < 0 || next > list.length) return false;
    const saved = current?.saved ?? draft;
    const paste = current?.paste ?? chat.draftPaste;
    const entry = list[next];
    recall.current = entry ? { chat: chat.session.id, at: next, saved, paste } : null;
    chat.setDraftPaste(entry ?? paste);
    const text = entry?.text ?? saved;
    onDraft(text);
    requestAnimationFrame(() => input.setSelectionRange(text.length, text.length));
    return true;
  };

  // Files past MAX_ATTACHMENTS are left out with a note.
  const files = chat.attachments;
  const attach = (added: readonly File[]) => void chat.attach(added).then((leftOut) => setAttachNote(leftOut ? TOO_MANY : ""));
  const full = files.length >= MAX_ATTACHMENTS;

  // Send stays off until every file is checked and PASS, or FLAG and continued; then the text, the files or both go.
  const submit = (text = draft.trim()) => {
    if ((!text && !files.length) || chat.busy || locked || loadingModel || !chat.attachmentsReady) return;
    setMention(null);
    onDraft("");
    recall.current = null;
    setAttachNote("");
    chat.sendDraft(text);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && !e.nativeEvent.isComposing) {
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedAt(mention.query.start);
        return setMention(null);
      }
      if (matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        return setMention({ ...mention, active: (mention.active + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length });
      }
      if (matches.length && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
        e.preventDefault();
        return pick(mention.active);
      }
    }
    const arrow = e.key === "ArrowUp" || e.key === "ArrowDown";
    if (arrow && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
      const input = e.currentTarget;
      const up = e.key === "ArrowUp";
      // Only from the first line (Up) or the last line (Down), so the arrows still move within a long message;
      // while a recalled message is shown, from anywhere, so a message of several lines does not stop the browsing.
      const edge = browsing() !== null || (up ? !draft.slice(0, input.selectionStart).includes("\n") : !draft.slice(input.selectionEnd).includes("\n"));
      if (edge && step(up, input)) return e.preventDefault();
    }
    if (isSendKey(e.nativeEvent)) {
      e.preventDefault();
      if (!e.repeat) submit(); // a held Enter sends once
    }
  };

  const placeholder = mcp
    ? `Chat with ${mcp.names.app}. Approve its payments here.`
    : chat.ended ? "This chat has ended. Start a new chat to go on." : locked ? "Choose an answer above, or None of these to type your own" : PLACEHOLDER;
  const status = mention ? (matches.length ? `${matches[mention.active]!.name}, ${mention.active + 1} of ${matches.length}. Up and down to choose, Enter to insert.` : "No saved contact matches.") : "";

  // One invoice, ready to use, whose rows code paired, and nothing typed yet: offer to pay them.
  const invoice = files.length === 1 && chat.attachmentsReady && !draft.trim() && !locked && !mcp ? files[0]!.verdict : null;
  const rows = invoice?.paymentRows ?? 0;
  const unsafe = invoice?.unsafeRows ?? [];

  return (
    <div className="grid gap-1.5">
      {rows > 0 && (
        <InvoiceOptions
          rows={rows}
          unsafe={unsafe}
          disabled={chat.busy || loadingModel}
          onPay={() => submit(payText(unsafe))}
          onPaySome={() => {
            onDraft(PAY_SOME_TEXT);
            requestAnimationFrame(() => {
              inputRef.current?.focus();
              inputRef.current?.setSelectionRange(PAY_SOME_TEXT.length, PAY_SOME_TEXT.length);
            });
          }}
        />
      )}
      <form
        id="chat-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="relative flex flex-wrap items-end gap-1.5 rounded-[26px] bg-sheet p-2 shadow-float transition-shadow focus-within:shadow-[0_0_0_2px_var(--color-jade),var(--shadow-float)]"
      >
        {mention && !locked && (
          <ul id="mention-list" role="listbox" aria-label="Saved contacts" className="animate-rise absolute right-0 bottom-[calc(100%+8px)] left-0 z-10 max-h-64 overflow-y-auto rounded-[20px] bg-sheet p-1.5 shadow-float">
            {matches.length ? (
              matches.map((c, i) => (
                <li
                  key={c.address}
                  id={`mention-${i}`}
                  role="option"
                  aria-selected={i === mention.active}
                  onMouseDown={(e) => {
                    e.preventDefault(); // keeps the focus (and the caret) in the chat box
                    pick(i);
                  }}
                  className={cx("flex cursor-pointer items-baseline justify-between gap-3 rounded-xl px-3 py-2.5", i === mention.active && "bg-well")}
                >
                  <span>{c.name}</span>
                  <span className="text-[13.5px] text-ink-3">{shortAddress(c.address)}</span>
                </li>
              ))
            ) : (
              <li className="px-3 py-2.5 text-ink-3">{contacts.length ? `No saved contact matches "${mention.query.query}"` : "No saved contacts yet. Add one in Contacts."}</li>
            )}
          </ul>
        )}
        {files.length > 0 && (
          <div
            id="attached-file"
            className="flex max-h-[45dvh] basis-full flex-wrap items-center gap-1.5 overflow-y-auto px-2 pt-1 [scrollbar-width:thin]"
          >
            {files.map(({ key, file: f, verdict: v, busy }) => {
              const remove = () => {
                chat.detach(key);
                setAttachNote('');
              };
              if (v && v.verdict !== 'PASS') {
                return (
                  <div key={key} className="basis-full rounded-2xl bg-well p-3">
                    <Verdict
                      verdict={{ ...storedVerdict(v), label: f.name }}
                      busy={busy}
                      expired={false}
                      onContinue={
                        v.verdict === 'FLAG' && !v.confirmed
                          ? () => void chat.continueAttachment(key)
                          : undefined
                      }
                      onRemove={remove}
                    />
                  </div>
                );
              }
              return (
                <span
                  key={key}
                  className="inline-flex max-w-full items-center gap-2 rounded-xl bg-well py-1.5 pr-1.5 pl-3 text-[14px]"
                  data-attachment={attachmentIcon(f)}
                  data-verdict={v?.verdict ?? 'checking'}
                >
                  <Icon name={attachmentIcon(f)} className="size-4 shrink-0 text-ink-2" />
                  <span className="truncate">{f.name}</span>
                  {!v && <span className="shrink-0 text-ink-3">Checking…</span>}
                  {v?.verdict === 'PASS' && (
                    <Icon name="check" className="size-4 shrink-0 text-jade" />
                  )}
                  <button
                    type="button"
                    aria-label={`Remove ${f.name}`}
                    disabled={!v}
                    onClick={remove}
                    className="grid size-6 place-items-center rounded-full text-ink-3 hover:bg-hair hover:text-ink disabled:opacity-40"
                  >
                    <Icon name="x" className="size-3.5" />
                  </button>
                </span>
              );
            })}
            {attachNote && (
              <span id="attach-note" role="status" className="text-[13.5px] text-ink-3">
                {attachNote}
              </span>
            )}
          </div>
        )}
        <label title={full ? TOO_MANY : `Attach PDFs or pictures (up to ${MAX_ATTACHMENTS})`} className="relative grid size-11 shrink-0 cursor-pointer place-items-center rounded-full text-ink-2 hover:bg-well hover:text-ink has-[input:disabled]:cursor-not-allowed has-[input:disabled]:opacity-40 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-jade">
          <Icon name="paperclip" />
          <input
            id="document-upload"
            type="file"
            multiple
            accept={["application/pdf", ...PICTURE_TYPES].join(",")}
            aria-label="Attach PDFs or pictures"
            disabled={!reader.configured || full || chat.busy}
            className="sr-only"
            onChange={(e) => {
              const picked = [...(e.target.files ?? [])];
              e.target.value = "";
              if (picked.length) attach(picked);
              inputRef.current?.focus();
            }}
          />
        </label>
        <textarea
          ref={inputRef}
          id="chat-message"
          name="message"
          rows={1}
          value={draft}
          disabled={locked}
          placeholder={placeholder}
          aria-label="Message"
          aria-describedby="composer-hint"
          aria-controls="mention-list"
          autoComplete="off"
          onChange={(e) => {
            onDraft(e.target.value);
            recall.current = null;
            if (!e.target.value) chat.setDraftPaste({ pasted: false, pastes: [] }); // an emptied box holds nothing pasted
            setDismissedAt(null);
            updateMention(e.target.value, e.target, null);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && updateMention(draft, e.currentTarget)}
          onClick={(e) => updateMention(draft, e.currentTarget)}
          onBlur={() => setMention(null)}
          onPaste={onPaste}
          className="h-11 min-w-0 flex-1 resize-none bg-transparent px-1 py-[10px] text-[16px]/6 outline-none placeholder:text-ink-3 disabled:cursor-not-allowed"
        />
        <span id="composer-hint" className="sr-only">
          Enter sends. Shift+Enter adds a new line. Up and down recall earlier messages. Type @ to pick a saved contact.
        </span>
        <span className="sr-only" aria-live="polite">
          {status}
        </span>
        {!mcp && <ModelMenu forNewChat={forNewChat} />}
        {chat.canStop && (
          <button
            id="stop-reply"
            type="button"
            aria-label="Stop the reply"
            title="Stop the reply"
            disabled={chat.stopping}
            onClick={() => chat.stop()}
            className="grid size-11 shrink-0 place-items-center rounded-full bg-action text-on-action transition-opacity disabled:opacity-40"
          >
            <Icon name="stop" className="size-4 shrink-0" />
          </button>
        )}
        {/* Hidden, not removed, while Stop shows: test drivers read its disabled state to see a reply end. */}
        <button
          id="send-message"
          type="submit"
          aria-label="Send message"
          hidden={chat.canStop}
          disabled={locked || chat.busy || loadingModel || !chat.attachmentsReady}
          className={cx("grid size-11 shrink-0 place-items-center rounded-full bg-action text-on-action transition-opacity disabled:opacity-35", !files.length && "[form:has(textarea:placeholder-shown)_&]:opacity-35")}
        >
          <Icon name="arrowUp" className="size-[18px] shrink-0" />
        </button>
      </form>
      <p id="agent-status" role="status" className={cx("min-h-5 px-5 text-[13.5px] text-ink-3", chat.replying && "text-transparent")}>
        {models.error && !models.card.open ? <span className="text-coral">{models.error}</span> : chat.modelNotice && !chat.replying && !forNewChat ? <span id="model-notice" className="text-ink-2">{chat.modelNotice}</span> : chat.status}
      </p>
      <ModelNotes />
    </div>
  );
}
