import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { WalletRequestView } from "#packages/core/automations/index.js";
import type { BatchReview, TransferReview } from "#packages/core/controller/index.js";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { DialogHeader } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { KeyValues } from "@/components/ui/key-values";
import { Orb } from "@/components/ui/orb";
import { groupable, groupFeasibility, groupReady, groupTickFields, leftAfter, membersAsking, memberText, ORIGIN_TEXT, rowNote, STATE_TEXT, tickedTotal } from "@/features/transfers/lib/batch";
import { isWaiting, pairedReading, reviewSummary } from "@/features/transfers/lib/transfer-review";
import type { IntentField } from "#packages/core/intent/index.js";
import { WalletRequestCard } from "@/features/automations/components/wallet-request-card";
import { LimitOrderCard } from "@/features/limit-orders/components/limit-order-card";
import { limitTitle } from "@/features/limit-orders/lib/limit-text";
import { itemTitle, type OverlayItem } from "@/features/transfers/lib/approvals";
import { shortAddress } from "@/lib/format";
import { cx } from "@/lib/utils";
import { useApprovals, useServices } from "@/providers/services-provider";
import { useWalletName } from "@/features/wallet/hooks/use-wallet-info";
import { TickBox, TransferCard } from "./transfer-card";

const TITLES = { held: "Automatic payments need your answer", group: "Send these payments together?", single: "Approve this transaction?" } as const;

/** Where each card sits: the front one, then up to two a side, smaller and further back; the rest wait out of sight. */
const SLOTS: Record<string, string> = {
  "-2": "z-10 origin-left -translate-x-[50px] scale-[0.88]",
  "-1": "z-20 origin-left -translate-x-[38px] scale-[0.94]",
  "0": "z-30 origin-center",
  "1": "z-20 origin-right translate-x-[38px] scale-[0.94]",
  "2": "z-10 origin-right translate-x-[50px] scale-[0.88]",
};
const slot = (offset: number) => SLOTS[String(offset)] ?? cx(SLOTS[offset < 0 ? "-2" : "2"], "pointer-events-none opacity-0");

const FEATURE_ICONS: Partial<Record<WalletRequestView["feature"], IconName>> = {
  scheduled_payment: "calendar",
  recurring_payment: "repeat",
  stream_payment: "waves",
  agent_spend_limit: "gauge",
  spending_budget: "gauge",
  approve_swap_revoke: "switch",
  batch_payment: "layers",
  panic_button: "siren",
};

function useBookName(): (address: string) => string | null {
  const { addressBook } = useServices();
  return (address) => addressBook.entries().find((c) => c.address.toLowerCase() === address.toLowerCase())?.name ?? null;
}

/** Where this item stands in the deck: one dot each, the front one long; a dot brings its card to the front. */
function Queue({ deck, front, onPick }: { deck: readonly OverlayItem[]; front: number; onPick: (key: string) => void }) {
  const nameOf = useBookName();
  if (deck.length < 2) return <span className="flex-1" />;
  return (
    <span className="flex flex-1 items-center" role="group" aria-label={`${front + 1} of ${deck.length} waiting`}>
      {deck.map((i, n) => (
        <button
          key={i.key}
          type="button"
          aria-label={itemTitle(i, nameOf)}
          aria-current={n === front}
          data-action="approval-show"
          onClick={() => onPick(i.key)}
          className="group grid h-5 place-items-center px-[2.5px]"
        >
          <i className={cx("h-1.5 rounded-full transition-[width,background-color] duration-300", n === front ? "w-[18px] bg-ink" : "w-1.5 bg-ink-3/35 group-hover:bg-ink-3")} />
        </button>
      ))}
    </span>
  );
}

/** What a card behind the front one shows at its edge, enough to tell which it is: the person paid, or what kind of request. */
function PeekMark({ item }: { item: OverlayItem }) {
  const nameOf = useBookName();
  if (item.kind === "single" && !item.review.swap && !item.review.approval && !item.review.revoke) {
    return <Orb address={item.review.recipient} name={nameOf(item.review.recipient) ?? item.review.recipientName} size="xs" />;
  }
  const icon: IconName =
    item.kind === "held"
      ? "repeat"
      : item.kind === "group"
        ? "layers"
        : item.kind === "limit"
          ? "target"
          : item.kind === "wallet"
            ? (FEATURE_ICONS[item.view.feature] ?? "wallet")
            : item.review.swap
              ? "switch"
              : item.review.revoke
                ? "ban"
                : "key";
  return (
    <span className="grid size-7 place-items-center rounded-full bg-well text-ink-2">
      <Icon name={icon} className="size-4" />
    </span>
  );
}

/** A card behind the front one: a soft edge, the nearest with its mark; clicking it brings it to the front. */
function Peek({ item, offset, onPick }: { item: OverlayItem; offset: number; onPick: () => void }) {
  const nameOf = useBookName();
  const left = offset < 0;
  const near = Math.abs(offset) === 1;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={itemTitle(item, nameOf)}
      data-action="approval-show"
      onClick={onPick}
      className={cx("group relative size-full cursor-pointer transition-[translate] duration-300 ease-(--ease-out)", left ? "hover:-translate-x-1" : "hover:translate-x-1")}
    >
      <span className={cx("absolute inset-0 rounded-[30px] shadow-float blur-[1.5px] transition-colors duration-300 group-hover:bg-sheet", near ? "bg-sheet/75" : "bg-sheet/45")} />
      {near && (
        <span className={cx("absolute top-[24px] animate-fade opacity-80 transition-opacity duration-300 group-hover:opacity-100", left ? "left-[6px]" : "right-[6px]")}>
          <PeekMark item={item} />
        </span>
      )}
    </button>
  );
}

/** Whether a scrolling card has more above or below what shows, kept up to date as it scrolls or its content changes. */
function useScrollEdges() {
  const ref = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const above = el.scrollTop > 1;
      const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      setEdges((e) => (e.above === above && e.below === below ? e : { above, below }));
    };
    // Every browser has ResizeObserver; the test DOM does not, and there it measures once.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    el.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      ro?.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, []);
  return [ref, edges] as const;
}

/** The front card: what used to be the approval window, standing in the deck. */
function Front({ item, deck, front, onPick }: { item: OverlayItem; deck: readonly OverlayItem[]; front: number; onPick: (key: string) => void }) {
  const approvals = useApprovals();
  const titleId = useId();
  const [scroller, edges] = useScrollEdges();
  // A single transfer leads with its amount; the others keep their question as the title.
  const lead = item.kind === "single";
  // A card that scrolls shades the edge with more behind it, so it reads as continuing rather than cut off.
  const shade = "pointer-events-none absolute inset-x-0 z-10 to-transparent transition-opacity duration-300";
  return (
    <div className="relative h-full">
      <span aria-hidden className={cx(shade, "top-0 h-10 rounded-t-[30px] bg-linear-to-b from-ink/[0.06]", edges.above ? "opacity-100" : "opacity-0")} />
      <span aria-hidden className={cx(shade, "bottom-0 h-20 rounded-b-[30px] bg-linear-to-t from-ink/[0.16]", edges.below ? "opacity-100" : "opacity-0")} />
      {/* relative: the cards' tick boxes are sr-only (position: absolute); positioned against this scrolling section they
          stay inside it. Positioned against the wrapper above, a box far down a tall card stretched the page, and focusing
          it scrolled the whole overflow-hidden page out of view (the white page). */}
      <section ref={scroller} id="approval-dialog" aria-labelledby={titleId} className="relative h-full overflow-x-hidden overflow-y-auto overscroll-contain rounded-[30px] bg-sheet shadow-float [scrollbar-width:none]">
        <div key={item.key} data-deck-content className="animate-fade">
          <DialogHeader
            titleId={titleId}
            title={item.kind === "limit" ? limitTitle(item.record) : item.kind === "wallet" ? item.view.title : TITLES[item.kind]}
            showTitle={!lead}
            aside={<Queue deck={deck} front={front} onPick={onPick} />}
            closeLabel="Decide later"
            closeAction="approval-later"
            onClose={() => approvals.later(item.key)}
          />
          <div id="approval-body" className="grid gap-5 px-[26px] pt-3 pb-[26px]">
            {item.kind === "held" && <HeldQuestion held={item.reviews} />}
            {item.kind === "group" && (
              <>
                <GroupCard group={item.group} />
                {item.group.members.filter(isWaiting).map((m) => (
                  <TransferCard key={m.proposalId} review={m} ctx={approvals.cardContext(m, true)} embedded />
                ))}
              </>
            )}
            {item.kind === "limit" && <LimitOrderCard id={item.record.id} framed={false} />}
            {item.kind === "wallet" && <WalletRequestCard requestId={item.view.requestId} framed={false} />}
            {item.kind === "single" && <TransferCard review={item.review} ctx={approvals.cardContext(item.review)} framed={false} />}
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * Steps through the deck with the arrow keys (outside text fields and other windows) and a sideways swipe.
 * While a swipe goes on, the cards follow the fingers; a short swipe is enough to move one card, and they
 * spring back when it ends without one. A sideways swipe never scrolls a card or goes back a page.
 */
function useDeckNavigation(go: (step: number) => boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const swipe = useRef({ x: 0, y: 0, axis: "", locked: false, timer: 0 });
  useEffect(() => {
    const deck = ref.current;
    const drag = (px: number) => deck?.style.setProperty("--drag", `${px}px`);
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable], dialog[open]")) return;
      e.preventDefault();
      go(e.key === "ArrowLeft" ? -1 : 1);
    };
    const onWheel = (e: WheelEvent) => {
      const s = swipe.current;
      // The gesture ends at a pause: the cards spring back and the next swipe may move again.
      window.clearTimeout(s.timer);
      s.timer = window.setTimeout(() => {
        Object.assign(s, { x: 0, y: 0, axis: "", locked: false });
        delete deck?.dataset.dragging;
        drag(0);
      }, 140);
      s.x += e.deltaX;
      s.y += e.deltaY;
      if (!s.axis && Math.abs(s.x) + Math.abs(s.y) > 4) s.axis = Math.abs(s.x) > Math.abs(s.y) ? "x" : "y";
      if (s.axis !== "x") return;
      e.preventDefault();
      // After a step, the rest of the swipe (a trackpad's momentum) moves nothing.
      if (s.locked) return;
      const step = Math.sign(s.x);
      if (Math.abs(s.x) >= 24 && go(step)) {
        s.locked = true;
        delete deck?.dataset.dragging;
        drag(0);
        return;
      }
      if (deck) deck.dataset.dragging = "";
      drag(Math.max(-48, Math.min(48, -s.x * 0.5)));
    };
    window.addEventListener("keydown", onKey);
    deck?.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKey);
      deck?.removeEventListener("wheel", onWheel);
    };
  });
  return ref;
}

/** The cards in a row, the front one in the middle: older ones to the left, newer to the right. */
function Deck({ item, deck }: { item: OverlayItem; deck: readonly OverlayItem[] }) {
  const approvals = useApprovals();
  const front = Math.max(0, deck.findIndex((i) => i.key === item.key));
  const pick = (key: string) => {
    if (key !== item.key) approvals.open(key);
  };
  const ref = useDeckNavigation((step) => {
    const next = deck[front + step];
    if (next) pick(next.key);
    return !!next;
  });
  // The cards share one grid cell: the front card's content sets the height (up to the room there is) and
  // the cards behind it stretch to match. The height is measured and set, so a taller or shorter front card
  // grows or shrinks the deck smoothly instead of jumping.
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    const content = ref.current?.querySelector<HTMLElement>("[data-deck-content]");
    if (!content) return;
    // Its layout height, not its drawn size: a card coming to the front is still scaled down while it grows.
    const measure = () => setHeight(content.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(content);
    return () => ro.disconnect();
  }, [ref, item.key]);
  return (
    <div ref={ref} className="flex size-full translate-x-(--drag,0px) flex-col transition-[translate] duration-300 ease-(--ease-out) data-dragging:duration-0" onKeyDown={(e) => e.key === "Escape" && approvals.later(item.key)}>
      {/* max-h-full: a tall front card (a group of several payments) scrolls inside itself. Without the cap the deck
          grows past the page, and focusing a tick box scrolls the whole overflow-hidden page out of view (white page). */}
      <div className="relative grid max-h-full min-h-0 grid-rows-[minmax(0,1fr)] transition-[height] duration-[250ms] ease-(--ease-out)" style={{ height }}>
        {deck.map((i, n) => (
          <div key={i.key} className={cx("col-start-1 row-start-1 mx-10 min-h-0 sm:mx-[94px] transition-[translate,scale,opacity,transform-origin] duration-500 ease-(--ease-out)", slot(n - front))}>
            {n === front ? <Front item={i} deck={deck} front={front} onPick={pick} /> : Math.abs(n - front) <= 2 && <Peek item={i} offset={n - front} onPick={() => pick(i.key)} />}
          </div>
        ))}
        <DeckArrow side={-1} item={deck[front - 1]} onPick={pick} />
        <DeckArrow side={1} item={deck[front + 1]} onPick={pick} />
      </div>
      <Combine deck={deck} item={item} />
    </div>
  );
}

/** Previous or next card, outside the cards at the deck's edge; hidden at either end of the deck. */
function DeckArrow({ side, item, onPick }: { side: -1 | 1; item: OverlayItem | undefined; onPick: (key: string) => void }) {
  return (
    <button
      type="button"
      aria-label={side < 0 ? "Older card" : "Newer card"}
      data-action={side < 0 ? "approval-older" : "approval-newer"}
      disabled={!item}
      onClick={() => item && onPick(item.key)}
      className={cx(
        "absolute top-1/2 z-40 grid size-7 -translate-y-1/2 place-items-center rounded-full bg-sheet text-ink-2 shadow-lift transition-[opacity,color,scale] duration-300 hover:scale-105 hover:text-ink disabled:pointer-events-none disabled:opacity-0",
        side < 0 ? "left-3" : "right-3",
      )}
    >
      <Icon name="caretDown" className={cx("size-4", side < 0 ? "rotate-90" : "-rotate-90")} />
    </button>
  );
}

/**
 * Waiting items as a row of cards to the right of the page: held automatic payments first, then groups
 * (with each payment below, for ticks), then single transfers, then limit-order cards, then MetaMask
 * requests. It opens by itself after the assistant's reply has finished, or at any time with Review in the
 * chat; nothing in it can be approved while a reply runs. Esc and ✕ mean "Later", never a decision;
 * approving takes that card out while MetaMask has it (the others stay, locked).
 */
export function ApprovalDeck() {
  const approvals = useApprovals();
  const current = approvals.current();
  const live = current ? { item: current.item, deck: approvals.deck() } : null;
  // While it closes, the last cards stay drawn so they slide out with it.
  const [kept, setKept] = useState(live);
  if (live && (live.item.key !== kept?.item.key || live.deck.length !== kept.deck.length)) setKept(live);
  const shown = live ?? kept;
  // It stands centred in the room right of the chat (which moves left by 180px): half the page less 160px.
  return (
    <aside aria-label="Waiting for your approval" inert={!live} className="pointer-events-none absolute inset-0 z-30 flex justify-center overflow-hidden xl:left-auto xl:w-[max(680px,calc(50%-160px))] xl:overflow-visible">
      {/* Too narrow to stand beside the chat: it covers it, over a shade that means "Later" like Esc. */}
      <span aria-hidden className={cx("absolute inset-0 bg-ground/70 backdrop-blur-sm transition-opacity duration-500 xl:hidden", live ? "pointer-events-auto opacity-100" : "opacity-0")} onClick={() => current && approvals.later(current.item.key)} />
      <div className={cx("relative h-full w-[680px] max-w-full pt-1 pb-5 transition-[opacity,translate] duration-500 ease-(--ease-out)", live ? "pointer-events-auto opacity-100" : "translate-x-16 opacity-0")}>
        {shown && <Deck item={shown.item} deck={shown.deck} />}
      </div>
    </aside>
  );
}

/** "A and B", "A, B and C". */
const listNames = (names: readonly string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * Under the deck, once for all cards: every waiting payment that can go in one confirmation, named, joined
 * into a group card with one press. Nothing is approved by it. It shows only while one of those payments is
 * the front card, so it never sits under a card it has nothing to do with.
 */
function Combine({ deck, item }: { deck: readonly OverlayItem[]; item: OverlayItem }) {
  const approvals = useApprovals();
  const walletName = useWalletName();
  const nameOf = useBookName();
  const payments = approvals.batchSupport === "none" ? [] : groupable(deck.flatMap((i) => (i.kind === "single" ? [i.review] : [])));
  if (payments.length < 2) return null;
  if (item.kind !== "single" || !payments.some((r) => r.proposalId === item.review.proposalId)) return null;
  const names = payments.map((r) => r.recipientName ?? nameOf(r.recipient) ?? shortAddress(r.recipient));
  return (
    <Button
      label={payments.length > 3 ? `Combine ${payments.length} payments` : `Combine ${listNames(names)}`}
      icon="layers"
      title={`One confirmation in ${walletName} and one network fee, and either all of them go through or none does.${approvals.batchSupport === "ready" ? " MetaMask will first ask to switch your account to a MetaMask smart account." : ""}`}
      disabled={approvals.replying || approvals.busy !== null}
      data-action="group-create"
      onClick={() => void approvals.createGroup()}
      className="mt-4 shrink-0 animate-fade self-center"
    />
  );
}

/** Paying held automatic payments one at a time could pay only some, so it needs this explicit yes. */
function HeldQuestion({ held }: { held: readonly TransferReview[] }) {
  const approvals = useApprovals();
  const replying = approvals.replying;
  const ids = held.map((r) => r.proposalId);
  return (
    <Callout
      tone="caution"
      alert
      title={`${held.length} automatic payments could not be paid together. Nothing was paid.`}
      body="Pay them one at a time instead? Each is checked again and paid only if it still fits your MetaMask permission, so some may be paid and others not. Or approve each yourself on its card."
      items={[held[0]?.execution?.heldForUser ?? "", ...held.map((r) => reviewSummary(r))]}
      actions={
        <>
          <Button label="Yes, pay them one at a time" variant="primary" size="sm" disabled={replying} data-action="auto-one-by-one" data-ids={ids.join(",")} onClick={() => void approvals.payOneByOne(ids)} />
          <Button label="No, I will approve each" variant="ghost" size="sm" disabled={replying} data-action="auto-decline" data-ids={ids.join(",")} onClick={() => approvals.declineOneByOne(ids)} />
        </>
      }
    />
  );
}

/** What each group tick says the user checked, for every payment above at once. */
const GROUP_TICK_TEXT: Partial<Record<IntentField, string>> = {
  recipient: "I have checked every recipient address above against the document, character by character.",
  amount: "I have checked every amount above against the document.",
};

/**
 * The user's own ticks for a group, once per value rather than once per payment: one for every recipient and
 * one for every amount (plus any other value a payment asks about). Each tick gives that value's tick to every
 * payment that asks for it, so Send and the controller still see each payment's own ticks.
 */
function GroupTicks({ group, locked }: { group: BatchReview; locked: boolean }) {
  const approvals = useApprovals();
  const fields = groupTickFields(group);
  if (!fields.length) return null;
  const workedOut = group.members.some((m) => m.requiredConfirmations.some((c) => c.field === "amount") && pairedReading(m)?.workedOut);
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 font-semibold">These payments come from a document: check them yourself</legend>
      {fields.map((field) => {
        const asking = membersAsking(group, field);
        const text = GROUP_TICK_TEXT[field] ?? `I have checked every ${field} above against the document.`;
        return (
          <TickBox
            key={field}
            checked={asking.every((id) => approvals.ticks(id).has(field))}
            disabled={locked}
            text={field === "amount" && workedOut ? `${text} Some amounts are not in my words; the assistant worked them out.` : text}
            data={{ "data-action": "group-tick", "data-confirm": field, "data-group-id": group.batchId }}
            onChange={(checked) => approvals.tickGroupField(group.batchId, field, checked)}
          />
        );
      })}
    </fieldset>
  );
}

/**
 * Several payments sent with one MetaMask confirmation, all or nothing. Each row can be unticked; the card
 * then reruns the controller's own feasibility rules on the ticked ones (#410). Nothing here decides what may be sent.
 */
function GroupCard({ group }: { group: BatchReview }) {
  const approvals = useApprovals();
  const walletName = useWalletName();
  const replying = approvals.replying;
  const nameOf = useBookName();
  const [stateText, tone] = STATE_TEXT[group.state];
  const open = group.state === "awaiting_user_approval";
  const ticks = (id: string) => approvals.ticks(id);
  const leftOut = open ? approvals.leftOut(group.batchId) : new Set<string>();
  const picked = group.members.filter((m) => !leftOut.has(m.proposalId));
  const partial = picked.length < group.members.length;
  const live = open ? groupFeasibility(group, leftOut) : null;
  const rowOf = new Map(live?.rows.map((r) => [r.id, r]) ?? []);
  const left = open ? leftAfter(group, live) : null;
  const locked = approvals.busy !== null;
  // With rows unticked, the balance checks are the card's own live ones; the controller checks the rest again on approval.
  const failed = group.checks.filter((c) => c.status === "fail" && !(partial && (c.id === "batch_eth_total" || c.id === "batch_token_total"))).map((c) => c.message);
  const request = group.request;
  const ids = { "data-group-id": group.batchId };
  return (
    <article id={`group-${group.batchId}`} aria-label={`Group of ${group.members.length} payments`} className="transfer grid min-w-0 gap-5">
      <header className="transfer-head flex items-center justify-between gap-2">
        <p className="transfer-kind text-[13.5px] text-ink-3">
          {group.members.length} payments together{request && request.pages > 1 ? ` · part ${request.page} of ${request.pages}` : ""}
        </p>
        <Badge tone={tone}>{stateText}</Badge>
      </header>
      <p className="text-[14px] text-ink-3">{ORIGIN_TEXT[group.createdBy]}</p>
      {request && request.pages > 1 && open && (
        <p className="text-[14px] text-ink-3" data-request-id={request.requestId}>
          {`Your request has ${request.total} payments, more than ${walletName} takes in one confirmation, so they come in ${request.pages} parts. The next part appears once this one is confirmed; cancelling here also cancels the parts after it.`}
        </p>
      )}
      <ol className="grid gap-3">
        {group.members.map((m, i) => {
          const row = rowOf.get(m.proposalId);
          const note = rowNote(group, live, row?.status, row?.asset);
          const out = leftOut.has(m.proposalId);
          return (
            <li key={m.proposalId} className={cx("flex min-w-0 items-center gap-3 [overflow-wrap:anywhere]", out && "opacity-55")} data-row-status={row?.status}>
              {open && (
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-jade"
                  checked={!out}
                  disabled={locked}
                  aria-label={`Send ${memberText(m, (a) => nameOf(a) ?? undefined)}`}
                  data-action="group-row"
                  data-id={m.proposalId}
                  {...ids}
                  onChange={(e) => approvals.toggleRow(group.batchId, m.proposalId, e.target.checked)}
                />
              )}
              <span className="w-4 shrink-0 text-right text-[13.5px] font-medium text-ink-3">{i + 1}.</span>
              <Orb address={m.recipient} name={nameOf(m.recipient) ?? m.recipientName} size="sm" />
              <span className="grid min-w-0 flex-1">
                <span className={cx("font-medium", out && "line-through")}>{memberText(m, (a) => nameOf(a) ?? undefined)}</span>
                <span className="text-[13px] tracking-[0.01em] text-ink-3">{m.recipient}</span>
                {note && <span className="text-[13px] text-coral">{note}</span>}
              </span>
              {!open && <Badge>{m.state.replace(/_/g, " ")}</Badge>}
            </li>
          );
        })}
      </ol>
      <KeyValues
        rows={[
          {
            label: partial ? "Total of the ticked ones" : "Total",
            value: (partial ? tickedTotal(group, leftOut) : null) ?? group.totals.map((t) => `${t.amount} ${t.asset}`).join(" + "),
          },
          ...(group.members[0] ? [{ label: "Network", value: group.members[0].networkName }] : []),
          ...(group.estimatedFeeEth ? [{ label: "Network fee", value: `about ${group.estimatedFeeEth} ETH at the network's current price, paid once; ${walletName} shows the final fee` }] : []),
          ...(left ? [{ label: partial ? "Left after the ticked ones" : "Left after these", value: left }] : []),
          ...(group.txHash ? [{ label: "Transaction", value: group.txHash, mono: true }] : []),
        ]}
      />
      {group.upgradeRequired && open && (
        <Callout tone="caution" title="MetaMask will ask to upgrade your account first" body="It switches your account to MetaMask's smart account, in the same transaction. ETHPS only accepts MetaMask's own smart account contract." />
      )}
      {failed.length > 0 && <Callout tone="negative" title="These payments cannot be sent together" items={failed} alert />}
      {open && <GroupTicks group={group} locked={locked} />}
      {group.error && <Callout tone="negative" title={group.error.message} items={group.error.details ?? []} alert />}
      {group.warnings.length > 0 && <Callout tone="caution" title="Check this" items={group.warnings} alert />}
      {(open || group.state === "wallet_requested") && (
        <div className="grid gap-2.5">
          {open ? (
            <>
              <button
                type="button"
                className={cx(buttonClass("primary", "lg"), "w-full")}
                disabled={!groupReady(group, ticks, leftOut) || locked || replying}
                data-action={partial ? "group-send-selected" : "group-send"}
                data-digest={group.digest}
                {...ids}
                onClick={() => void approvals.sendGroup(group.batchId, group.digest)}
              >
                {locked ? `Waiting for ${walletName}` : replying ? "Waiting for the assistant" : partial ? `Send selected (${picked.length})` : "Send together"}
              </button>
              {replying && <p className="text-center text-[13.5px] text-ink-3">You can send these once the assistant's reply ends.</p>}
              {partial && <p className="text-center text-[13.5px] text-ink-3">{`The ${group.members.length - picked.length} unticked ${group.members.length - picked.length === 1 ? "payment is" : "payments are"} recorded as rejected and not sent.`}</p>}
              <span className="flex justify-center gap-2">
                {partial && <Button label="Tick all again" variant="ghost" disabled={locked} data-action="group-tick-rows" {...ids} onClick={() => approvals.tickAllRows(group.batchId)} />}
                <Button
                  label={request && request.pages > 1 ? "Cancel remaining" : "Cancel group"}
                  variant="ghost"
                  disabled={locked}
                  data-action="group-cancel"
                  {...ids}
                  onClick={() => approvals.cancelGroup(group.batchId)}
                />
              </span>
            </>
          ) : (
            <Button label="Check again" disabled={locked} data-action="group-refresh" {...ids} onClick={() => void approvals.refreshGroup(group.batchId)} />
          )}
        </div>
      )}
    </article>
  );
}
