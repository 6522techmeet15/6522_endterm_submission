import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cx } from "@/lib/utils";
import { WalletMenu } from "@/features/wallet/components/wallet";
import { useApprovals, useAutomations } from "@/providers/services-provider";
import { ViewToggle } from "./view-toggle";

export type View = "home" | "chat" | "activity" | "contacts" | "settings" | "debug";

const TABS = [
  { view: "home", label: "Home", id: "nav-home" },
  { view: "chat", label: "Chat", id: "nav-chat" },
  { view: "activity", label: "Activity", id: "nav-activity" },
  { view: "contacts", label: "People", id: "nav-people" },
] as const;

/** The mark: a seal with a tick, in the aura's two colours. */
export function BrandMark({ className = "size-[26px]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="ethps-mark" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#49d1ad" />
          <stop offset="1" stopColor="#3b82c4" />
        </linearGradient>
      </defs>
      <path d="M16 2.5 28 9v14L16 29.5 4 23V9Z" fill="url(#ethps-mark)" />
      <path d="m10.5 16.2 3.8 3.8 7.4-8" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

type TopBarProps = {
  view: View;
  /** The Chat tab is shown: a chat was started or opened in this browser tab. */
  chatTab: boolean;
  /** The Chat tab is folding away (New chat). */
  tabLeaving?: boolean;
  onView: (view: View) => void;
  onConnect: () => void;
  onUpgrade: () => void;
};

/** Brand, the places (Home, Chat once a chat is open, Activity, People), then Settings and the account. */
export function TopBar({ view, chatTab, tabLeaving = false, onView, onConnect, onUpgrade }: TopBarProps) {
  // Everything the approval window would show (payments, groups, limit orders, MetaMask requests), and the
  // MetaMask requests already open in MetaMask.
  const inWallet = useAutomations().service?.requests().filter((r) => r.state === "in_wallet").length ?? 0;
  const waiting = useApprovals().items().length + inWallet;
  const current = view === "debug" ? "chat" : view;
  // One white pill slides to the current tab (its place and width are set as CSS variables, not a style object).
  const nav = useRef<HTMLElement>(null);
  // The Chat tab grows in only when it appears while the page is open, not when a reload already has it.
  const [chatTabAtLoad, setChatTabAtLoad] = useState(chatTab);
  if (!chatTab && chatTabAtLoad) setChatTabAtLoad(false); // once folded away, it grows in again next time
  useLayoutEffect(() => {
    const place = () => {
      const el = nav.current;
      const tab = el?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!el) return;
      el.style.setProperty("--pill-x", `${tab?.offsetLeft ?? 0}px`);
      el.style.setProperty("--pill-w", `${tab?.offsetWidth ?? 0}px`);
      el.dataset.pill = tab ? "on" : "off";
    };
    place();
    // Widths change once the web fonts arrive, and with the window.
    void document.fonts?.ready.then(place);
    window.addEventListener("resize", place);
    // And while the Chat tab grows in.
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    for (const tab of nav.current?.querySelectorAll("button") ?? []) resized?.observe(tab);
    return () => {
      window.removeEventListener("resize", place);
      resized?.disconnect();
    };
  }, [current, chatTab, tabLeaving]);
  return (
    <header className="z-20 grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 bg-ground/85 px-4 py-2.5 backdrop-blur-md sm:gap-x-4 sm:px-6 md:h-[68px] md:py-0 lg:grid-cols-[1fr_auto_1fr]">
      <button type="button" onClick={() => onView("home")} className="inline-flex items-center gap-2.5 justify-self-start font-display text-[19px] font-semibold tracking-[-0.02em]">
        <BrandMark />
        <span className="max-sm:hidden">ETHPS</span>
      </button>
      <nav ref={nav} aria-label="Main" className="group/nav relative flex max-w-full gap-1 justify-self-center max-md:col-span-3 max-md:row-start-2 overflow-x-auto rounded-full bg-well p-1 [scrollbar-width:none]">
        <span aria-hidden="true" className="absolute top-1 bottom-1 left-0 w-[var(--pill-w)] translate-x-[var(--pill-x)] rounded-full bg-sheet shadow-lift transition-[translate,width,opacity] duration-300 ease-out group-data-[pill=off]/nav:opacity-0" />
        {TABS.filter((t) => t.view !== "chat" || chatTab).map((t) => (
          <button
            key={t.view}
            id={t.id}
            type="button"
            aria-current={current === t.view ? "page" : undefined}
            onClick={() => onView(t.view)}
            className={cx(
              "relative shrink-0 rounded-full px-3 py-[7px] sm:px-[18px] text-[14.5px] font-medium whitespace-nowrap text-ink-2 transition-colors duration-300 hover:text-ink",
              current === t.view && "text-ink",
              t.view === "chat" && (tabLeaving ? "pointer-events-none animate-tab-out overflow-hidden" : !chatTabAtLoad && "animate-tab-in overflow-hidden"),
            )}
          >
            {t.label}
            {t.view === "activity" && waiting > 0 && <span className="absolute top-1.5 right-[7px] size-[7px] rounded-full bg-amber" title={`${waiting} waiting for you`} />}
          </button>
        ))}
      </nav>
      <div className="flex shrink-0 items-center gap-1.5 justify-self-end max-md:col-start-3 max-md:row-start-1">
        <ViewToggle view={view} onView={onView} />
        <Button id="open-settings" label="Settings" icon="settings" variant="ghost" iconOnly aria-current={view === "settings" ? "page" : undefined} onClick={() => onView("settings")} className="aria-[current=page]:bg-well aria-[current=page]:text-ink" />
        <WalletMenu onConnect={onConnect} onUpgrade={onUpgrade} />
      </div>
    </header>
  );
}
