import { useEffect, useRef, useState } from "react";
import { Aura } from "@/components/ui/aura";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { errorId, FIELD_CLASS, invalidProps } from "@/components/ui/field";
import { Icon, type IconName } from "@/components/ui/icon";
import { Markdown } from "@/components/ui/markdown";
import { Mark, Orb } from "@/components/ui/orb";
import { ASK_ANSWER_MAX, type ChatItem } from "@/features/chat/lib/chat-model";
import { CURRENCY, type ChoiceKind, type QuestionRow } from "@/features/chat/lib/choices";
import { attachmentIcon } from "@/features/documents/lib/documents";
import { mcpClientTitle } from "@/features/mcp-bridge/lib/mcp-bridge";
import { useNameOf } from "@/features/automations/hooks/use-form";
import { itemTitle } from "@/features/transfers/lib/approvals";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { cx } from "@/lib/utils";
import { useApprovals, useChat, useServices } from "@/providers/services-provider";
import { AppMessage } from "./app-message";
import { OpenWindowButton } from "@/features/system/components/private-window";
import { ChatCard } from "./chat-card";
import { Composer } from "./composer";
import { ReaderFound } from "./reader-found";
import { Verdict } from "./verdict";

export type HomeAction = "send" | "receive" | "swap";

const ACTIONS: readonly [HomeAction, string, IconName][] = [
  ["send", "Send", "arrowUpRight"],
  ["receive", "Receive", "arrowDownLeft"],
  ["swap", "Swap", "switch"],
];

const EXAMPLES = ["What's my balance?", "Send 0.01 ETH to Rahul", "Who can spend my tokens?"];

type ChatViewProps = {
  onReview: (proposalId: string) => void;
  onConnect: () => void;
  onAction: (action: HomeAction) => void;
  /** "home": the balance with Send, Receive and Swap over a chat box that starts a new chat; "chat": the open chat's thread. */
  place?: "home" | "chat";
  /** Home only: a message written there has gone into its new chat. */
  onStarted?: () => void;
};

/** The chat has nothing of the user's yet: only the app's own notes (a server that cannot be reached, a confirmation). */
export const chatEmpty = (items: readonly ChatItem[]) => items.every((i) => i.kind === "ethps" || i.kind === "unsaved");

/**
 * A click in the chat box's model menu that sets the chat's model, effort or thinking, or opens More models to pick
 * one; not the Effort row, which only opens its own list.
 */
const modelChange = (target: EventTarget) => {
  const button = target instanceof Element ? target.closest("[role=menu] button") : null;
  return !!button && (button.getAttribute("role") !== "menuitem" || button.getAttribute("data-action") === "more-models");
};

/** Home, or the open chat's thread with its chat box. */
export function ChatView({ onReview, onConnect, onAction, place = "chat", onStarted }: ChatViewProps) {
  const chat = useChat();
  const [draft, setDraft] = useState("");
  // The draft belongs to the open chat: another chat starts with an empty box, as ChatModel drops its pasted record.
  const [draftChat, setDraftChat] = useState(chat.session.id);
  if (draftChat !== chat.session.id) {
    setDraftChat(chat.session.id);
    setDraft("");
  }
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  // Home stays while the chat holds only the app's own notes (a server that cannot be reached, a confirmation).
  const empty = chatEmpty(chat.items);
  const home = place === "home";
  const centred = home || empty;

  // Home's box always starts a new chat. The open one (the Chat tab's) is left only when something is typed,
  // pasted or attached here, or a model is picked in its menu, before that lands, so the draft, its pasted marks
  // and the model belong to the new chat, not the Chat tab's.
  const started = useRef<string | null>(null);
  const fresh = () => {
    if (!home) return;
    if (!empty) {
      if (chat.busy) return; // the open chat is still replying: it cannot be left yet
      const paste = chat.draftPaste; // pasted while it replied: still pasted in the new chat (#367)
      chat.newChat();
      chat.setDraftPaste(paste);
      setDraftChat(chat.session.id);
    }
    started.current = chat.session.id;
  };
  useEffect(() => {
    if (home && !empty && started.current === chat.session.id) {
      started.current = null;
      onStarted?.();
    }
  }, [home, empty, chat.session.id, onStarted]);

  // Messages rest at the bottom, next to the input, like any chat.
  useEffect(() => {
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [chat.items, chat.replying]);

  // The chat box stays in one place in the page (so it keeps focus when the first message goes); while
  // the chat is empty, Home and the box are centred together, and scroll together when they do not fit the
  // window (a short window, or a document check under the box), so the box is never cut off.
  return (
    <div className={cx("flex min-h-0 flex-1 flex-col", centred && "overflow-y-auto [scrollbar-width:thin]")}>
      <div ref={threadRef} id="thread" className={cx("flex flex-col px-6", centred ? "mt-auto shrink-0" : "flex-1 overflow-auto [scrollbar-width:thin]")}>
        {centred ? (
          <div id="chat-empty" className={cx("beside-deck mx-auto grid w-full max-w-[680px] gap-11 pb-3", home && "pt-14")}>
            {home && <Home onConnect={onConnect} onAction={onAction} />}
            <div className="grid gap-3 empty:hidden">
              <Waiting />
              {empty && chat.items.length > 0 && (
                <div id="chat" aria-live="polite" className="grid gap-3 [&>*]:animate-rise">
                  {chat.items.map((item) => (
                    <Item key={item.id} item={item} onReview={onReview} onTypeOwn={() => inputRef.current?.focus()} />
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div id="chat" aria-live="polite" className="beside-deck mx-auto mt-auto flex w-full max-w-[680px] flex-col gap-[22px] py-4 [&>*]:animate-rise">
            {chat.items.map((item) => (
              <Item key={item.id} item={item} onReview={onReview} onTypeOwn={() => inputRef.current?.focus()} />
            ))}
            {chat.replying && <Replying zkapi={chat.paidThroughZkapi} />}
          </div>
        )}
      </div>
      <div
        className={cx("beside-deck mx-auto w-full max-w-[728px] shrink-0 px-6 pt-2 pb-4", centred && "mb-auto animate-rise pb-16 [animation-delay:320ms]")}
        onPasteCapture={fresh}
        onChangeCapture={fresh}
        // Up and Down recall sent messages in the box itself; in the model menu they only move between its rows.
        onKeyDownCapture={(e) => e.target === inputRef.current && (e.key === "ArrowUp" || e.key === "ArrowDown") && fresh()}
        onClickCapture={(e) => modelChange(e.target) && fresh()}
      >
        {/* Home's box stays mounted when it leaves the open chat, so it keeps focus and the key being typed. */}
        <Composer key={home ? "home" : chat.session.id} draft={draft} onDraft={setDraft} inputRef={inputRef} forNewChat={home && !empty} />
        {centred && (
          <Examples
            onPick={(text) => {
              fresh();
              setDraft(text);
              inputRef.current?.focus();
            }}
          />
        )}
      </div>
    </div>
  );
}

/** Under the empty chat box: questions to start with; one fills the box. */
function Examples({ onPick }: { onPick: (text: string) => void }) {
  const { mcp } = useServices();
  const chat = useChat();
  if (mcp) return null;
  return (
    <div className="mt-6 flex flex-wrap justify-center gap-2" role="group" aria-label="Example questions">
      {EXAMPLES.map((text) => (
        <Button key={text} label={text} size="sm" data-action="suggest" disabled={chat.composerLocked} onClick={() => onPick(text)} />
      ))}
    </div>
  );
}

function Home({ onConnect, onAction }: { onConnect: () => void; onAction: (action: HomeAction) => void }) {
  const { mcp, wallet, model } = useServices();
  const state = useWalletInfo();
  const noWallet = !wallet.browserAvailable && !wallet.phoneConfigured;
  const connected = state.status === "ready" && state.address !== null;
  return (
    <div className="relative isolate grid justify-items-center gap-3 text-center">
      <Aura />
      {mcp ? (
        <>
          <h1 className="max-w-[16ch] font-display text-[clamp(36px,5vw,52px)]/[1.05] font-semibold tracking-[-0.03em] text-balance">{mcpClientTitle(mcp.client)} uses this page</h1>
          <p className="max-w-[44ch] text-[17px] text-ink-2">Ask {mcp.names.app} about your wallet or for a payment. You approve its payments here, then in your wallet.</p>
        </>
      ) : (
        <>
          <h1 className="max-w-[12ch] font-display text-[clamp(40px,6vw,64px)]/[1.02] font-semibold tracking-[-0.035em] text-balance">Pay anyone, safely.</h1>
          <p className="text-[17px] text-ink-2">Nothing leaves your wallet until you approve it.</p>
        </>
      )}
      {connected ? (
        <div className="group/acts -mx-12 -mb-8 -mt-3 flex animate-rise justify-center gap-16 px-12 py-8 [animation-delay:200ms]" aria-label="Wallet actions" role="group">
          {ACTIONS.map(([action, label, icon]) => (
            // Near the group all three grow; the one under the cursor lifts out of the page while the others blur back and slide away.
            <button
              key={action}
              type="button"
              data-home={action}
              onClick={() => onAction(action)}
              className="group relative grid justify-items-center gap-2 text-[14px] font-medium text-ink-2 outline-none transition-[translate,scale,color,opacity,filter] duration-500 ease-(--ease-out) group-hover/acts:scale-110 hover:z-10 hover:text-ink focus-visible:z-10 focus-visible:text-ink motion-reduce:transition-none [&:has(~_:focus-visible)]:-translate-x-6 [&:has(~_:hover)]:-translate-x-6 [&:has(~_:hover)]:opacity-75 [&:has(~_:hover)]:blur-[1px] [:focus-visible~&]:translate-x-6 [:hover~&]:translate-x-6 [:hover~&]:opacity-75 [:hover~&]:blur-[1px]"
            >
              <span className="grid size-14 origin-bottom place-items-center rounded-full bg-sheet text-ink shadow-float transition-[scale,translate,box-shadow] duration-500 ease-(--ease-out) group-hover:-translate-y-3 group-hover:scale-[1.4] group-hover:shadow-[0_28px_48px_-10px_rgb(16_24_32/0.35),0_10px_18px_-8px_rgb(16_24_32/0.25)] group-focus-visible:-translate-y-3 group-focus-visible:scale-[1.4] group-active:scale-[1.3] motion-reduce:transition-none">
                <Icon name={icon} className="size-[22px]" />
              </span>
              {label}
            </button>
          ))}
        </div>
      ) : (
        state.status !== "loading" && (
          <div className="mt-4">
            {noWallet ? (
              <div className="grid justify-items-center gap-3">
                <p className="max-w-[46ch] text-ink-2">A wallet is needed: without it the assistant cannot read balances or prepare transfers. No wallet extension was found in this browser. Install or enable one (MetaMask, Rabby, Coinbase Wallet…) and reload this page, or connect a phone wallet.</p>
                {model.privateWindow && <OpenWindowButton mode="setup" />}
              </div>
            ) : (
              <div className="grid justify-items-center gap-3">
                <Button label="Connect wallet" icon="wallet" variant="primary" size="lg" data-action="connect" onClick={onConnect} />
                <p className="text-[14px] text-ink-3">Without it the assistant cannot read balances or prepare transfers.</p>
                {model.privateWindow && (
                  <div id="setup-window-offer" className="grid max-w-[46ch] justify-items-center gap-2 text-center text-[14px] text-ink-3">
                    <p>Still setting MetaMask up? Google and Apple refuse sign-in over Tor. The setup window lets only their sign-in pages through directly.</p>
                    <OpenWindowButton mode="setup" />
                  </div>
                )}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

/** The first thing waiting for the user, one line above the chat box. */
function Waiting() {
  const approvals = useApprovals();
  const items = approvals.items();
  const nameOf = useNameOf();
  const first = items[0];
  if (!first) return null;
  const review = first.kind === "single" ? first.review : null;
  return (
    <div className="flex animate-rise items-center gap-3.5 rounded-[20px] bg-amber-soft py-2.5 pr-2.5 pl-3" data-waiting={first.key}>
      {review && !review.swap ? (
        <Orb address={review.recipient} name={review.recipientName ?? nameOf(review.recipient)} size="sm" />
      ) : (
        <Mark size="sm">
          <Icon name={first.kind === "limit" ? "target" : first.kind === "wallet" ? "calendar" : "switch"} className="size-[18px]" />
        </Mark>
      )}
      <p className="min-w-0 flex-1 text-left">
        <strong className="font-semibold">{itemTitle(first, nameOf)}</strong> <span className="text-ink-2">{items.length > 1 ? `and ${items.length - 1} more are waiting for you` : "is waiting for you"}</span>
      </p>
      <Button label="Review" variant="primary" size="sm" data-action="review-waiting" onClick={() => approvals.openAll(first.key)} />
    </div>
  );
}

/** The user's message as saved: typed text, pasted text set apart, the chosen answer and attachment chips. */
function UserMessage({ item }: { item: Extract<ChatItem, { kind: "user" }> }) {
  const chat = useChat();
  const pasted = item.pieces.some((p) => p.kind === "message" && p.parts.some((t) => t.pasted));
  return (
    <div className="flex max-w-[78%] flex-col items-end gap-1.5 self-end" data-status={item.status}>
      <div className="grid gap-2 rounded-[22px] rounded-br-md bg-action px-[18px] py-[11px] text-on-action whitespace-pre-wrap [overflow-wrap:anywhere]">
        {item.pieces.map((p, i) =>
          p.kind === "pasted" ? (
            <blockquote key={i} className="border-l-2 border-on-action/35 pl-3 text-on-action/75">
              {p.text}
            </blockquote>
          ) : p.kind === "document" || p.kind === "link" ? (
            <span key={i} className="inline-flex items-center gap-2 justify-self-end rounded-xl bg-on-action/15 px-3 py-1.5 text-[14px]" data-document={p.id}>
              <Icon name={p.kind === "link" ? "link" : attachmentIcon(p)} className="size-4 shrink-0" />
              {p.kind === "link" ? p.url : p.name}
            </span>
          ) : p.kind === "message" ? (
            <span key={i}>
              {p.parts.map((t, j) =>
                t.pasted ? (
                  <span key={j} data-pasted="" className="rounded-md bg-on-action/15 px-1.5 py-0.5 text-on-action/80 [box-decoration-break:clone]">
                    <span className="sr-only">Pasted: </span>
                    {t.text}
                  </span>
                ) : (
                  t.text
                ),
              )}
            </span>
          ) : (
            <span key={i}>{p.text}</span>
          ),
        )}
      </div>
      {pasted && <p className="pr-1 text-right text-[13px] text-ink-3">Grey text was pasted text. Verify it before approving payments.</p>}
      {item.note && (
        <p className={cx("flex items-center gap-2 pr-1 text-[13.5px]", item.status === "blocked" || item.status === "failed" ? "text-coral" : "text-ink-3")}>
          <span>
            {item.note}
            {item.reason ? `. ${item.reason}` : ""}
          </span>
          {item.retry && <Button label="Retry" size="sm" variant="ghost" data-action="retry" onClick={() => chat.retry(item.id)} />}
          {item.direct && <Button label="Send without hiding my address" size="sm" variant="ghost" data-action="send-direct" onClick={() => chat.sendDirectly(item.id)} />}
        </p>
      )}
    </div>
  );
}

/** A zkAPI reply still waiting after this long is most likely waiting for the client to make and prove a new paid key (#506). */
const ZKAPI_KEY_HINT_MS = 8_000;

/**
 * Where the reply will land, while the model works on it (the status line says it for screen readers). `zkapi`: the
 * message is paid through the zkAPI client, and a slow reply says why.
 */
function Replying({ zkapi }: { zkapi: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!zkapi) return;
    const timer = setTimeout(() => setSlow(true), ZKAPI_KEY_HINT_MS);
    return () => clearTimeout(timer);
  }, [zkapi]);
  return (
    <div id="assistant-replying" aria-hidden="true" className="flex flex-col gap-1.5 self-start">
      <span className="text-[12.5px] font-medium text-ink-3">Assistant</span>
      <span className="flex items-center gap-1 py-2">
        {["", "[animation-delay:160ms]", "[animation-delay:320ms]"].map((delay) => (
          <span key={delay} className={cx("size-2 animate-blink rounded-full bg-ink-3", delay)} />
        ))}
      </span>
      {zkapi && slow && (
        <span data-zkapi-key className="text-[13px] text-ink-3">
          Preparing the private payment… The first message after a pause of a few minutes waits 25–40 s while zkAPI makes a new key.
        </span>
      )}
    </div>
  );
}

function Item({ item, onReview, onTypeOwn }: { item: ChatItem; onReview: (id: string) => void; onTypeOwn: () => void }) {
  const chat = useChat();
  switch (item.kind) {
    case "user":
      return <UserMessage item={item} />;
    case "assistant":
      return (
        <div className="flex max-w-[86%] flex-col gap-1.5 self-start text-[15.5px]/[1.6]">
          {/* Says who wrote it: the model's text, unlike the app's own notes on their coloured ground. */}
          <span className="text-[12.5px] font-medium text-ink-3">Assistant</span>
          {item.reasoning && (
            <details className="text-[14px] text-ink-3">
              <summary className="cursor-pointer">Thinking</summary>
              <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.reasoning}</p>
            </details>
          )}
          {item.text && (
            <div className="[overflow-wrap:anywhere]">
              <Markdown text={item.text} />
            </div>
          )}
          {item.note && <span className="text-[13.5px] text-amber">{item.note}</span>}
        </div>
      );
    case "ethps":
      return (
        <AppMessage label={item.type === "error" ? "Error" : item.type === "warning" ? "Warning" : "ETHPS"} error={item.type === "error" || item.type === "blocked"} className={`msg-${item.type}`}>
          {item.text}
        </AppMessage>
      );
    case "card":
      return <ChatCard entry={item.entry} onReview={onReview} />;
    case "unsaved":
    case "secret":
      return (
        <AppMessage label="Error" error>
          {item.text}
        </AppMessage>
      );
    case "reader-found":
      return <ReaderFound title={item.title} detail={item.detail} lines={item.lines} />;
    case "document":
      return (
        <AppMessage label="" className="msg-document">
          <Verdict
            verdict={item.verdict}
            busy={item.busy}
            onContinue={item.documentId && !item.verdict.confirmed && item.verdict.verdict === "FLAG" ? () => void chat.continueDocument(item.id, item.documentId!) : undefined}
            expired={!item.documentId}
          />
        </AppMessage>
      );
    case "choices":
      return <Choices item={item} onTypeOwn={onTypeOwn} />;
    case "pause":
      return (
        <Callout
          tone="caution"
          alert
          title="The assistant cannot propose transfers right now"
          body={`${item.max ?? "Several"} of its proposals failed safety checks within a few minutes. That can mean something in the chat, a document or a website is steering it. Read the chat before you let it propose again.`}
          actions={<Button label="Let the assistant propose again" size="sm" data-action="resume-proposals" onClick={() => chat.resumeProposals()} />}
        />
      );
  }
}

/** Each row's question, written by the page. `subject`: what it asks about (a saved name, an amount as written, a field). */
function question(row: QuestionRow): string {
  const s = row.subject;
  switch (row.kind) {
    case "collision":
      return `"${s}" is the name of a saved contact, but here it may mean something else, such as a reason or an amount. Did you mean the contact?`;
    case "amount":
      return `${s ? `"${s}"` : "The amount you wrote"} can be read more than one way. Which amount did you mean?`;
    case "send":
      return row.swap
        ? "ETHPS checks that each swap is one you asked for, and it could not confirm this one from your messages. Swap, or not?"
        : "ETHPS checks that each payment is one you asked for, and it could not confirm this one from your messages. Send it, or not?";
    case "contact":
      return "No contact has exactly the name you wrote. Did you mean one of these?";
    case "pay":
      return "Which token should be swapped from? These are the ones in your wallet.";
    case "token":
      return "No token on the app's list has exactly the name you wrote. Did you mean one of these?";
    case "missing":
      if (s === "pay") return "Which token should be swapped from?";
      if (s === "receive") return "Which token should you receive?";
      if (s === "amount") return row.swap ? "How much should be swapped?" : "How much should be sent?";
      if (s === CURRENCY) return "ETHPS pays in ETH or US dollars, not in the currency you used. Type the amount in US dollars or ETH, or the exchange rate, for example 1 USD = 95 INR.";
      return "Who should receive it? A contact's name, an ENS name or a 0x address.";
    case "ask":
      return `The assistant asks: ${row.question ?? ""}`;
    case "document":
      return "This document shows more than one payee or total, and ETHPS cannot tell which amount belongs to which address. Check the invoice, then choose the payment to prepare, or None of these to type it yourself.";
    case "document-single":
      return "This document names one payee and one total. Check them against the invoice. Pay prepares a transfer card for you to review; nothing is sent until you approve it in your wallet.";
    case "document-contact":
      return "This document names a payee but gives no wallet address, and the name is one of your contacts. Pay sends to that contact's saved address, not to anything on the page. Check the name and amount against the invoice; nothing is sent until you approve it in your wallet.";
  }
}

const GROUP_LABELS: Partial<Record<ChoiceKind, string>> = {
  amount: "Which amount did you mean?",
  send: "Send this payment?",
  contact: "Which contact did you mean?",
  token: "Which token did you mean?",
  pay: "Which token should be swapped from?",
  collision: "Did you mean the contact?",
  missing: "Your answer",
  ask: "Your answer",
};

/** The answer card: every question the page has, answered together. Buttons come from code, never the model's reply. */
function Choices({ item, onTypeOwn }: { item: Extract<ChatItem, { kind: "choices" }>; onTypeOwn: () => void }) {
  const chat = useChat();
  const first = item.rows[0]!;
  const single = item.rows.length === 1;
  const offer = single && (first.kind === "document-single" || first.kind === "document-contact");
  const done = item.disabled || item.none;
  return (
    <AppMessage label="" className="msg-choices">
      <div className="grid w-full gap-4" data-choices={item.group}>
        <p>
          {single && first.kind === "ask" ? (
            question(first)
          ) : (
            <>
              <strong className="font-semibold">ETHPS</strong>{" "}
              {single ? question(first) : "A few things to check. Your answers are sent together once each one has an answer."}
            </>
          )}
          {item.rows.some((r) => r.kind === "collision") && " The assistant reads your message only after you answer."}
        </p>
        {item.rows.map((row) => (
          <Row key={row.key} item={item} row={row} single={single} />
        ))}
        {!done && (
          <div className="flex">
            <Button
              label={offer ? "Not now" : "None of these"}
              variant="ghost"
              size="sm"
              data-action="choose-none"
              data-group={item.group}
              onClick={() => {
                chat.chooseNone(item.id, item.group);
                onTypeOwn();
              }}
            />
          </div>
        )}
      </div>
    </AppMessage>
  );
}

/** One question of the card: its buttons, and a field when the answer may be typed. */
function Row({ item, row, single }: { item: Extract<ChatItem, { kind: "choices" }>; row: QuestionRow; single: boolean }) {
  const chat = useChat();
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const picked = item.picked[row.key];
  const typedAnswer = item.typed.includes(row.key) ? picked : undefined;
  const disabled = item.disabled || item.none;
  const fieldId = `${item.group}-${row.key}`;
  const take = () => {
    const problem = chat.answerTyped(item.id, item.group, row.key, text);
    setError(problem);
    if (!problem) setTyping(false);
  };
  return (
    <div className={cx("grid gap-2", !single && "border-t border-hair pt-3")} data-row={row.key}>
      {!single && <p>{question(row)}</p>}
      {row.why && <p className="text-ink-2">Why: {row.why}</p>}
      <div role="group" aria-label={(row.kind === "send" && row.swap ? "Make this swap?" : GROUP_LABELS[row.kind]) ?? "Which payment do you want to make?"} className="flex flex-wrap gap-2">
        {row.choices.map((c) => (
          <Button
            key={c.reply}
            label={row.kind === "document-single" ? c.reply : c.label}
            variant={picked === c.reply ? "primary" : "secondary"}
            size="sm"
            disabled={disabled}
            aria-pressed={picked === c.reply || undefined}
            data-action="choose"
            data-group={item.group}
            data-kind={row.kind}
            onClick={() => chat.choose(item.id, item.group, row.key, c.reply)}
          />
        ))}
        {row.input && row.kind !== "missing" && !typing && (
          <Button label="Type it" variant="ghost" size="sm" disabled={disabled} data-action="type-answer" data-group={item.group} onClick={() => setTyping(true)} />
        )}
      </div>
      {typedAnswer !== undefined && !typing && <p className="text-[13.5px] text-ink-2">Your answer: {typedAnswer}</p>}
      {row.input && (typing || (row.kind === "missing" && typedAnswer === undefined)) && !item.disabled && !item.none && (
        <form
          className="flex flex-wrap items-start gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            take();
          }}
        >
          <div className="grid min-w-[220px] flex-1 gap-1">
            <input
              id={fieldId}
              aria-label={GROUP_LABELS[row.kind] ?? "Your answer"}
              className={cx(FIELD_CLASS, "min-h-10 bg-sheet")}
              placeholder={row.input === "amount" ? "For example 0.05 ETH" : "Type your answer"}
              value={text}
              maxLength={row.kind === "ask" ? ASK_ANSWER_MAX : 60}
              autoFocus={typing}
              onChange={(e) => setText(e.target.value)}
              {...invalidProps(fieldId, error)}
            />
            {error && (
              <p id={errorId(fieldId)} className="text-[13.5px] text-coral">
                {error}
              </p>
            )}
          </div>
          <Button label="Use this" type="submit" size="sm" variant="primary" data-action="use-answer" data-group={item.group} />
        </form>
      )}
    </div>
  );
}
