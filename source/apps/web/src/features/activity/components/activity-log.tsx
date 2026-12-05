import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import type { TransferReview } from "#packages/core/controller/index.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StatusMessage, type Message } from "@/components/ui/callout";
import { Icon, type IconName } from "@/components/ui/icon";
import { KeyValues, type KeyValue } from "@/components/ui/key-values";
import { ExpandRow, Rows } from "@/components/ui/list-row";
import { Mark, Orb } from "@/components/ui/orb";
import { Section } from "@/components/ui/section";
import { loadActivity, TX_HASH, type ActivityEntry } from "@/features/activity/lib/activity";
import { useNameOf } from "@/features/automations/hooks/use-form";
import { LimitRow } from "@/features/limit-orders/components/limit-orders-panel";
import { isLive } from "@/features/limit-orders/lib/limit-text";
import { TransferCard } from "@/features/transfers/components/transfer-card";
import { STATE_TONES, stateLabel } from "@/features/transfers/lib/transfer-review";
import { NETWORK } from "@/lib/config";
import { clockTime, dayName, shortAddress, timeAgo } from "@/lib/format";
import { cx } from "@/lib/utils";
import { useApprovals, useChanges, useLimitOrders, useServices } from "@/providers/services-provider";

const explorer = NETWORK.blockExplorerUrl && /^https:\/\/[^\s"'<>]+$/.test(NETWORK.blockExplorerUrl) ? NETWORK.blockExplorerUrl.replace(/\/$/, "") : null;

const MARKS: Record<ActivityEntry["kind"], IconName> = { native_transfer: "send", erc20_transfer: "send", uniswap_swap: "switch", erc20_approve: "key", erc20_revoke: "lock" };
/** States in which the money left (or is leaving) the account. */
const MOVED = new Set<string>(["confirmed", "submitted", "wallet_requested", "approved", "auto_authorised", "session_signing"]);

/**
 * Activity → Done: every transfer, swap and approval prepared on this network and what became of it, from
 * the chat server's record, with the limit orders that finished. Newest first, by day. A proposal of this
 * page load opens to its full card; an older one to what the record kept.
 */
export function ActivityLog() {
  const { core, activityRemote, activityRecorder } = useServices();
  const limits = useLimitOrders();
  useChanges(core.changes);
  const [data, setData] = useState<{ entries: ActivityEntry[]; note: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const reviews = core.controller?.listReviews() ?? [];
  // Read again whenever one of this page's proposals changes state.
  const changed = reviews.map((r) => `${r.proposalId}:${r.state}`).join(",");

  const load = useCallback(
    () => loadActivity(activityRemote, activityRecorder, core.controller?.listReviews() ?? [], NETWORK.key).then(setData),
    [activityRemote, activityRecorder, core],
  );
  useEffect(() => {
    void load();
  }, [load, changed]);

  const shown = data && !data.note ? data.entries.length : 0;
  const clear = async () => {
    setConfirming(false);
    try {
      const removed = await activityRemote!.clear(NETWORK.key);
      activityRecorder.forget();
      setMessage({ tone: "ok", text: `Deleted ${removed} ${removed === 1 ? "row" : "rows"} of activity.` });
    } catch {
      setMessage({ tone: "error", text: "The activity database is not reachable, so nothing was deleted. Start the chat server and try again." });
    }
    await load();
  };

  // Waiting proposals are under Waiting for you.
  const items: { at: number; key: string; node: ReactNode }[] = [
    ...(data?.entries ?? [])
      .filter((e) => e.state !== "awaiting_user_approval")
      .map((e) => ({ at: Date.parse(e.created_at), key: e.id, node: <EntryRow key={e.id} entry={e} review={reviews.find((r) => r.proposalId === e.id)} /> })),
    ...(limits.unavailable ? [] : limits.records()).flatMap((r) => (r.kind === "limit_order" && r.order && !isLive(r) ? [{ at: r.createdAt, key: r.id, node: <LimitRow key={r.id} r={r} /> }] : [])),
  ].sort((a, b) => (Number.isNaN(b.at) ? -1 : Number.isNaN(a.at) ? 1 : b.at - a.at));
  const days: { day: string; nodes: ReactNode[] }[] = [];
  for (const item of items) {
    const day = Number.isNaN(item.at) ? "Date unknown" : dayName(item.at);
    const last = days[days.length - 1];
    if (last?.day === day) last.nodes.push(item.node);
    else days.push({ day, nodes: [item.node] });
  }

  return (
    <Section title="Done">
      <div id="activity-done" className="grid gap-3">
        {!data ? (
          <p className="text-ink-3">Loading activity…</p>
        ) : (
          <>
            {data.note && <p className="text-[14px] text-amber">{data.note}</p>}
            {items.length === 0 ? (
              <p className="text-ink-3">No transactions yet.</p>
            ) : (
              <div className="grid">
                {days.map((d, i) => (
                  <Fragment key={d.day}>
                    <h4 className={cx("pb-1 text-[13px] text-ink-3", i > 0 && "pt-3.5")}>{d.day}</h4>
                    <Rows>{d.nodes}</Rows>
                  </Fragment>
                ))}
              </div>
            )}
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {confirming ? (
            <>
              <span className="text-[14px] text-ink-2">
                Delete the record of all {shown} {shown === 1 ? "transaction" : "transactions"} on {NETWORK.name}? This cannot be undone. Transactions already sent stay on the blockchain.
              </span>
              <Button label="Delete activity" variant="caution" size="sm" data-action="clear-activity-yes" onClick={() => void clear()} />
              <Button label="Keep" variant="ghost" size="sm" data-action="clear-activity-cancel" onClick={() => setConfirming(false)} />
            </>
          ) : (
            shown > 0 && <Button label="Clear activity" variant="ghost" size="sm" icon="trash" className="-ml-3" disabled={!activityRemote} data-action="clear-activity" onClick={() => setConfirming(true)} />
          )}
        </div>
        <StatusMessage id="clear-activity-message" message={message} />
      </div>
    </Section>
  );
}

/**
 * One proposal. The harness reads settled proposals here: `details.activity`, its state in `summary .badge`,
 * its title in `.activity-title`, and the card (`article.transfer`, id `transfer-<id>`) inside.
 */
function EntryRow({ entry: e, review }: { entry: ActivityEntry; review: TransferReview | undefined }) {
  const approvals = useApprovals();
  const nameOf = useNameOf();
  const [now] = useState(() => Date.now());
  const when = Date.parse(e.created_at);
  const hash = TX_HASH.test(e.tx_hash) ? e.tx_hash : null;
  const payment = (e.kind === "native_transfer" || e.kind === "erc20_transfer") && /^0x[0-9a-fA-F]{40}$/.test(e.recipient);
  const moved = MOVED.has(e.state);
  // A confirmed one needs no label; its state stays readable for screen readers and the harness.
  const badge = <Badge tone={STATE_TONES[e.state]}>{stateLabel(e.state)}</Badge>;
  const facts: KeyValue[] = [
    // Which account paid: one page can be used with several wallets. Older rows have none.
    ...(e.account ? [{ label: "From", value: e.account, mono: true }] : []),
    ...(payment ? [{ label: "To", value: e.recipient, mono: true }] : []),
    ...(hash
      ? [
          {
            label: "Transaction",
            value: explorer ? (
              <a href={`${explorer}/tx/${hash}`} target="_blank" rel="noopener noreferrer">
                {hash.slice(0, 10)}…
              </a>
            ) : (
              <span title={hash}>{hash.slice(0, 10)}…</span>
            ),
          },
        ]
      : []),
  ];
  return (
    <ExpandRow
      className="activity"
      {...(review ? {} : { id: `transfer-${e.id}` })}
      lead={
        payment ? (
          <Orb address={e.recipient} name={e.recipient_name || nameOf(e.recipient)} />
        ) : (
          <Mark>
            <Icon name={MARKS[e.kind] ?? "send"} />
          </Mark>
        )
      }
      title={payment ? e.recipient_name || nameOf(e.recipient) || shortAddress(e.recipient) : e.title}
      titleClassName="activity-title"
      // A payment that did not go through says why on the row itself.
      sub={
        <span title={Number.isNaN(when) ? undefined : timeAgo(when, now)}>
          {Number.isNaN(when) ? "" : clockTime(when)}
          {e.reason && e.state !== "confirmed" && ` · ${e.reason}`}
        </span>
      }
      value={payment && e.amount ? <span className={cx(!moved && "text-ink-3")}>{`${moved ? "−" : ""}${e.amount} ${e.asset}`}</span> : undefined}
      end={e.state === "confirmed" ? <span className="sr-only">{badge}</span> : badge}
    >
      {review ? (
        <TransferCard review={review} ctx={approvals.cardContext(review)} framed={false} />
      ) : (
        <>
          {payment && <p className="font-medium [overflow-wrap:anywhere]">{e.title}</p>}
          {e.reason && <p className="text-ink-2 [overflow-wrap:anywhere]">{e.reason}</p>}
          {facts.length > 0 && <KeyValues rows={facts} />}
        </>
      )}
    </ExpandRow>
  );
}
