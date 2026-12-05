import { useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { KeyValues } from "@/components/ui/key-values";
import { netLog, type BgEvent, type BgSource } from "@/lib/net-log";
import { cx } from "@/lib/utils";
import { useAutomations, useChanges, useLimitOrders } from "@/providers/services-provider";
import { Code, pretty, Section } from "./flow-inspector";

const SOURCES: BgSource[] = ["Schedule", "Pay now", "Revoke", "Wallet request", "Limit order", "Transfer", "Receipt"];
const time = (at: number) => {
  const d = new Date(at);
  return `${d.toLocaleTimeString(undefined, { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};
const short = (hash: string) => `${hash.slice(0, 10)}…${hash.slice(-6)}`;
const num = (v: unknown) => (typeof v === "string" && v.startsWith("0x") ? BigInt(v).toString() : v === undefined || v === null ? "?" : String(v));
const tone = (ok: boolean | null) => (ok === true ? "text-jade" : ok === false ? "text-coral" : "text-amber");

/** A receipt from the app's own node: what actually happened on chain. */
export function ReceiptView({ hash }: { hash: string }) {
  useChanges(netLog.changes);
  const r = netLog.receipts.get(hash.toLowerCase());
  return (
    <Section title={`Transaction ${short(hash)}`} copy={r ? pretty(r) : hash}>
      {r === undefined ? (
        <p className="text-xs text-ink-3">Not looked up (debug mode was off, or the page has no connection to the app's node).</p>
      ) : r === null ? (
        <p className="text-xs text-amber">Waiting for it to be mined: the page asks the app's node every 4 s.</p>
      ) : (
        <>
          <KeyValues
            rows={[
              { label: "Status", value: r["status"] === "0x1" ? "success" : "reverted" },
              { label: "Hash", value: hash, mono: true },
              { label: "Block", value: num(r["blockNumber"]) },
              { label: "From", value: String(r["from"] ?? "?"), mono: true },
              { label: "To", value: String(r["to"] ?? r["contractAddress"] ?? "?"), mono: true },
              { label: "Gas used", value: num(r["gasUsed"]) },
              { label: "Gas price", value: `${num(r["effectiveGasPrice"])} wei` },
              { label: "Logs", value: String(Array.isArray(r["logs"]) ? r["logs"].length : 0) },
            ]}
          />
          <Code tall>{pretty(r)}</Code>
        </>
      )}
    </Section>
  );
}

/** What exists now: the schedules MetaMask lists and the limit orders, with their last check. */
function Now() {
  const automations = useAutomations();
  const limits = useLimitOrders();
  useChanges(automations.changes);
  useChanges(limits.changes);
  const schedules = automations.schedules.list?.schedules ?? [];
  const orders = limits.records();
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="grid content-start gap-2 rounded-xl border border-hair bg-sheet p-3">
        <p className="flex items-center gap-2 text-[13px] font-medium">
          Schedules and auto-pay <span className="text-xs font-normal text-ink-3">{automations.schedules.loading ? "reading…" : `${schedules.length} in MetaMask`}</span>
        </p>
        <p className="text-xs text-ink-3">They pay only when someone presses Pay now or opens a claim link: nothing runs them on a timer.</p>
        {automations.schedules.error && <p className="text-xs text-coral">{automations.schedules.error}</p>}
        {schedules.map((s) => (
          <details key={s.permissionId} className="rounded-lg border border-hair bg-sheet p-2">
            <summary className="flex cursor-pointer items-center gap-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate">{s.title}</span>
              <span className={cx("text-xs", tone(s.status === "active" ? true : null))}>{s.status}</span>
            </summary>
            <div className="mt-2 grid gap-2">
              <KeyValues
                rows={[
                  ...s.details.map((d) => ({ label: d.label, value: d.value })),
                  { label: "Permission", value: s.permissionId, mono: true },
                  { label: "Paid by", value: s.delegateIsAppKey ? "the app's own key (Pay now)" : s.claimLink ? "the recipient's key (claim link)" : s.delegate, mono: !s.delegateIsAppKey && !s.claimLink },
                  ...(automations.schedules.notes.get(s.permissionId.toLowerCase()) ? [{ label: "Last run", value: automations.schedules.notes.get(s.permissionId.toLowerCase())!.text }] : []),
                ]}
              />
              <Code>{pretty(s)}</Code>
            </div>
          </details>
        ))}
      </div>
      <div className="grid content-start gap-2 rounded-xl border border-hair bg-sheet p-3">
        <p className="flex items-center gap-2 text-[13px] font-medium">
          Limit orders <span className="text-xs font-normal text-ink-3">{orders.length} · the page checks open ones every 20 s</span>
        </p>
        {orders.map((r) => {
          const order = "order" in r ? r.order : undefined;
          return (
            <details key={r.id} className="rounded-lg border border-hair bg-sheet p-2">
              <summary className="flex cursor-pointer items-center gap-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate">{r.kind.replace(/_/g, " ")}</span>
                <span className="text-xs text-ink-3">{order?.checkedAt ? `checked ${time(order.checkedAt)}` : ""}</span>
                <span className="text-xs">{order ? `${r.state} · ${order.status}` : r.state}</span>
              </summary>
              <Code>{pretty(r)}</Code>
            </details>
          );
        })}
      </div>
    </div>
  );
}

/** Debug mode only: what ran outside a chat turn, as a timeline, with what it did on chain. */
export function BackgroundView() {
  useChanges(netLog.changes);
  const [only, setOnly] = useState<BgSource | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const events = netLog.background.filter((e) => !only || e.source === only);
  const current: BgEvent | null = netLog.background.find((e) => e.key === selected) ?? null;
  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <div className="grid min-h-0 min-w-0 flex-1 content-start gap-3 overflow-auto p-4">
        <Now />
        <div className="flex flex-wrap items-center gap-1.5">
          {[null, ...SOURCES].map((s) => (
            <button
              key={s ?? "all"}
              type="button"
              aria-pressed={only === s}
              onClick={() => setOnly(s)}
              className={cx("rounded-md px-2.5 py-1 text-xs", only === s ? "bg-jade-soft text-jade" : "bg-well text-ink-2 hover:text-ink")}
            >
              {s ?? "All"} <span className="text-ink-3">{netLog.background.filter((e) => !s || e.source === s).length}</span>
            </button>
          ))}
          <Button label="Clear" size="sm" variant="ghost" icon="trash" onClick={() => netLog.clearBackground()} />
        </div>
        {events.length ? (
          <ol className="grid gap-1.5">
            {[...events].reverse().map((e) => (
              <li key={e.key}>
                <button
                  type="button"
                  onClick={() => setSelected(e.key)}
                  aria-pressed={selected === e.key}
                  className={cx("flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-hair bg-sheet px-3 py-2 text-left text-[13px] hover:border-ink-3", selected === e.key && "ring-2 ring-jade")}
                >
                  <span className="font-mono text-xs text-ink-3">{time(e.at)}</span>
                  <span className="rounded-md bg-well px-1.5 text-xs text-ink-2">{e.source}</span>
                  <span className="min-w-0 flex-1 truncate">{e.title}</span>
                  <span className={cx("text-xs", tone(e.ok))}>{e.state}</span>
                  {e.txs.map((h) => {
                    const r = netLog.receipts.get(h);
                    return (
                      <span key={h} className={cx("font-mono text-[11px]", r ? (r["status"] === "0x1" ? "text-jade" : "text-coral") : "text-amber")}>
                        {short(h)} {r ? (r["status"] === "0x1" ? "✓ mined" : "✗ reverted") : "pending"}
                      </span>
                    );
                  })}
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <EmptyState title="Nothing in the background yet" body="Connect the wallet: schedules, Pay now, wallet requests, limit orders, sent transfers and their on-chain receipts show up here as they change." />
        )}
      </div>
      {current && (
        <aside aria-label="Event details" className="max-h-[55vh] min-h-0 shrink-0 overflow-auto border-t border-hair bg-ground p-4 lg:max-h-none lg:w-[clamp(360px,38vw,560px)] lg:border-t-0 lg:border-l">
          <header className="mb-3 flex items-start gap-2">
            <h3 className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
              {current.source}: {current.title}
            </h3>
            <Button label="Close details" icon="x" variant="ghost" iconOnly onClick={() => setSelected(null)} />
          </header>
          <div className="grid gap-3">
            <KeyValues
              rows={[
                { label: "At", value: time(current.at) },
                { label: "State", value: current.state },
                { label: "Id", value: current.id, mono: true },
              ]}
            />
            {current.txs.map((h) => (
              <ReceiptView key={h} hash={h} />
            ))}
            <Section title="Full record" copy={pretty(current.data)}>
              <Code tall>{pretty(current.data)}</Code>
            </Section>
          </div>
        </aside>
      )}
    </div>
  );
}
