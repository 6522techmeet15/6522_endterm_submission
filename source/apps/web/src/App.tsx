import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ToastStack } from "@/components/ui/toast";
import { Gallery } from "@/dev/gallery";
import { SettingsPreview } from "@/dev/settings-preview";
import { ActivityView } from "@/features/activity/components/activity-view";
import { UpgradeAccountDialog } from "@/features/automations/components/upgrade-account";
import { ticketFromHash } from "@/features/automations/lib/claim";
import { ChatView, chatEmpty, type HomeAction } from "@/features/chat/components/chat";
import { DebugLog } from "@/features/chat/components/debug-log";
import { ContactsView } from "@/features/contacts/components/contacts";
import { SendSheet } from "@/features/direct/components/send-sheet";
import { SwapSheet } from "@/features/direct/components/swap-sheet";
import { ModelsCard } from "@/features/model-picker/components/models-card";
import { SettingsView } from "@/features/settings/components/settings";
import { ApprovalDeck } from "@/features/transfers/components/approvals";
import { ReceiveSheet } from "@/features/wallet/components/receive-sheet";
import { ConnectDialog, NetworkAlert } from "@/features/wallet/components/wallet";
import { FundAlert } from "@/features/wallet/components/fund-alert";
import { ChatsDrawer } from "@/layout/chats-drawer";
import { TopBar, type View } from "@/layout/top-bar";
import { cx, reveal } from "@/lib/utils";
import { useApprovals, useChat, useServices } from "@/providers/services-provider";

// A claim link (<app>/#t=...) opens Receive over Home; the fragment never reaches a server.
const CLAIM_TICKET = ticketFromHash(window.location.hash);

// The Chat tab holds one chat, kept by id through reloads until New chat folds the tab away (or the chat is
// deleted); a new browser tab starts on Home without it.
const CHAT_TAB_KEY = "ethps.chat-tab";
const savedTabChat = (): string | null => {
  try {
    return sessionStorage.getItem(CHAT_TAB_KEY);
  } catch {
    return null;
  }
};
const saveTabChat = (id: string | null) => {
  try {
    if (id) sessionStorage.setItem(CHAT_TAB_KEY, id);
    else sessionStorage.removeItem(CHAT_TAB_KEY);
  } catch {
    // Without storage the tab lasts until the page is reloaded.
  }
};
// How long the Chat tab takes to grow in (animate-tab-in) before the page moves to it, or to fold away (animate-tab-out).
const TAB_IN_MS = 300;

export function App() {
  const chat = useChat();
  const approvals = useApprovals();
  const { models, toasts } = useServices();
  const [view, setView] = useState<View>("home");
  // The Chat tab's chat; null: no Chat tab.
  const [tabChat, setTabChat] = useState(savedTabChat);
  const chatTab = tabChat !== null;
  // New chat was chosen: the Chat tab folds away while the page is already on Home.
  const [tabLeaving, setTabLeaving] = useState(false);
  const [sheet, setSheet] = useState<{ kind: HomeAction; to?: string } | null>(CLAIM_TICKET ? { kind: "receive" } : null);
  const [chatsOpen, setChatsOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [upgrading, setUpgrading] = useState(false);

  // Whichever chat with messages is open (started on Home, opened from Chats) is the Chat tab's. The state follows
  // it while rendering, as React recommends for state that tracks other values (not in an effect, which renders
  // twice); the effect only saves it.
  const started = !chatEmpty(chat.items);
  const openId = chat.session.id;
  const follows = chatTab && started && openId !== tabChat;
  if (follows) setTabChat(openId);
  useEffect(() => {
    if (chatTab && started && openId === tabChat) saveTabChat(openId);
  }, [chatTab, started, openId, tabChat]);

  const tabIn = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(tabIn.current), []);

  // The Chat tab folds away (New chat, or its chat was deleted or is gone) and the page goes Home.
  const foldTab = useCallback(() => {
    clearTimeout(tabIn.current);
    setView("home");
    if (models.card.open) models.closeCard();
    if (tabChat === null) return;
    saveTabChat(null);
    setTabLeaving(true);
    tabIn.current = setTimeout(() => {
      setTabChat(null);
      setTabLeaving(false);
    }, TAB_IN_MS);
  }, [tabChat, models]);

  // A chat's view shows the Chat tab, never an empty chat: the first time the tab grows in and then the page moves
  // to it; when Home has left the tab's chat (something typed or a model picked there), that chat opens again first.
  const go = useCallback(
    async (next: View) => {
      clearTimeout(tabIn.current);
      // More models picks for the chat box beside it: one left open over the Chat tab's chat does not follow to Home.
      if (next === "home" && models.card.open) models.closeCard();
      if (tabLeaving && next !== "home") setTabLeaving(false); // a chat opened while the tab was folding keeps it
      if (next !== "chat" && next !== "debug") return setView(next);
      if (chatEmpty(chat.items)) {
        // Debug mode's Agent communication may show a chat not yet started; it grows no Chat tab.
        if (next === "debug" && tabChat === null) return setView(next);
        if (tabChat !== null) await chat.open(tabChat);
        if (tabChat === null || chat.session.id !== tabChat) return foldTab(); // gone, or the open chat is still replying
      }
      if (!chatTab) {
        setTabChat(chat.session.id);
        saveTabChat(chat.session.id);
        tabIn.current = setTimeout(() => setView(next), TAB_IN_MS);
        return;
      }
      setView(next);
    },
    [chat, chatTab, tabChat, tabLeaving, models, foldTab],
  );
  const toChat = useCallback(() => void go("chat"), [go]);

  if (import.meta.env.DEV && window.location.search === "?gallery") return <Gallery />;
  if (import.meta.env.DEV && window.location.search === "?settings-preview") return <SettingsPreview />;

  const deckOpen = approvals.current() !== null;
  // A new chat starts from Home's box: the Chat tab folds away until a message there starts one.
  const newChat = () => {
    chat.newChat();
    setChatsOpen(false);
    foldTab();
  };
  const connect = () => setConnecting(true);
  // Settings' Model: More models opens beside the chat it picks for, the Chat tab's (or Home's new chat without one).
  const openModels = async () => {
    await go(chatTab ? "chat" : "home");
    models.openCard();
  };
  const openInActivity = (id: string) => {
    void go("activity");
    reveal(`[id="transfer-${CSS.escape(id)}"], [data-limit-id="${CSS.escape(id)}"]`);
  };

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <TopBar view={view} chatTab={chatTab} tabLeaving={tabLeaving} onView={(next) => void go(next)} onConnect={connect} onUpgrade={() => setUpgrading(true)} />
      {/* Anything waiting for an answer stands to the right of the page. */}
      <div className={cx("relative flex min-h-0 flex-1", deckOpen && "xl:[--deck-shift:-180px]")}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="beside-deck mx-auto w-full max-w-[680px] px-6 empty:hidden">
            <NetworkAlert />
            <FundAlert />
          </div>
          {(view === "home" || view === "chat" || view === "debug") && (
            <div className="beside-deck mx-auto flex w-full max-w-[704px] shrink-0 justify-end gap-0.5 px-3 pb-1">
              <Button label="Chats" icon="chats" variant="ghost" size="sm" data-action="open-chats" onClick={() => setChatsOpen(true)} />
              {/* Home's box already starts a new chat. */}
              {view !== "home" && <Button label="New chat" icon="newChat" variant="ghost" size="sm" data-action="new-chat" onClick={newChat} />}
            </div>
          )}
          {/* A switch of place fades in; the key starts the fade again. */}
          <div key={view} className="flex min-h-0 flex-1 animate-fade flex-col">
            {view === "debug" ? (
              <DebugLog />
            ) : view === "contacts" ? (
              <ContactsView onPay={(to) => setSheet({ kind: "send", to })} />
            ) : view === "activity" ? (
              <ActivityView onSend={() => setSheet({ kind: "send" })} />
            ) : view === "settings" ? (
              <SettingsView onConnect={connect} onModels={() => void openModels()} onPeople={() => void go("contacts")} onPay={(to) => setSheet({ kind: "send", to })} />
            ) : (
              // Review brings a waiting card to the front of the deck; anything that no longer waits opens in Activity.
              <ChatView place={view === "home" ? "home" : "chat"} onStarted={toChat} onReview={(id) => approvals.review(id) || openInActivity(id)} onConnect={connect} onAction={(kind) => setSheet({ kind })} />
            )}
          </div>
        </div>
        <ApprovalDeck />
        {/* More models stands left of the chat box (Home's, or the Chat tab's); the page stays where it is. */}
        {(view === "home" || view === "chat") && <ModelsCard />}
      </div>

      <ChatsDrawer
        open={chatsOpen}
        chatId={chat.session.id}
        onClose={() => setChatsOpen(false)}
        onNewChat={newChat}
        onOpenChat={async (id) => {
          setChatsOpen(false);
          // The page moves once the chat is there, so the Chat tab never shows an empty one while it loads.
          await chat.open(id);
          if (view !== "debug" && chat.session.id === id) void go("chat");
        }}
        onRenameChat={(id, title) => chat.rename(id, title)}
        onDeleteChat={async (id) => {
          if (chat.busy) return; // nothing is deleted while a reply comes
          await chat.delete(id);
          if (id === tabChat) foldTab(); // the Chat tab's chat is gone, and the tab with it
        }}
      />
      <SendSheet open={sheet?.kind === "send"} to={sheet?.to} onClose={() => setSheet(null)} />
      <SwapSheet open={sheet?.kind === "swap"} onClose={() => setSheet(null)} />
      <ReceiveSheet open={sheet?.kind === "receive"} {...(CLAIM_TICKET ? { initialTicket: CLAIM_TICKET } : {})} onClose={() => setSheet(null)} />
      <ConnectDialog open={connecting} onClose={() => setConnecting(false)} />
      <UpgradeAccountDialog open={upgrading} onClose={() => setUpgrading(false)} />
      <ToastStack toasts={toasts} />
    </div>
  );
}
