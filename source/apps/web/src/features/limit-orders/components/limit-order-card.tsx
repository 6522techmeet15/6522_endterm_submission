import type { LimitOrderRecord, LimitRecord } from "#packages/core/limit/index.js";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Disclosure } from "@/components/ui/disclosure";
import { Orb } from "@/components/ui/orb";
import { KeyValues, type KeyValue } from "@/components/ui/key-values";
import { Stepper } from "@/components/ui/stepper";
import { TickBox } from "@/components/ui/tick-box";
import { Checks, foldedChecksLabel } from "@/features/transfers/components/transfer-card";
import { amount, approx, badgeOf, isLive, kindText, ORDER_TEXT, pricesOf, promptsText, requiredTicks, sellUnit, summaryOf } from "@/features/limit-orders/lib/limit-text";
import { timeAgo } from "@/lib/format";
import { NETWORK } from "@/lib/config";
import { cx } from "@/lib/utils";
import { useLimitOrders } from "@/providers/services-provider";
import { useWalletName } from "@/features/wallet/hooks/use-wallet-info";

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** A CoW limit order, its cancellation, or undoing what a stopped order left. Every text is code-written, except the marked agent note. */
export function LimitOrderCard({ id, framed = true }: { id: string; framed?: boolean }) {
  const limits = useLimitOrders();
  const r = limits.get(id);
  if (!r) return null;
  const [badge, tone] = badgeOf(r);
  return (
    <article
      id={`limit-${r.id}`}
      data-limit-order={r.id}
      aria-label={`${kindText(r)}: ${summaryOf(r)}`}
      className={cx("grid min-w-0 gap-5", framed && "rounded-[24px] bg-sheet p-5 shadow-float")}
    >
      <header className="flex items-center justify-between gap-2">
        <p className="text-[13.5px] text-ink-3">{kindText(r)} · CoW Protocol</p>
        <Badge tone={tone}>{badge}</Badge>
      </header>
      <What r={r} />
      <Verdict r={r} />
      {r.steps.length > 1 && <Stepper label="Steps" steps={r.steps.map((s) => ({ label: s.label, status: s.status === "skipped" ? "done" : s.status }))} />}
      <Ticks r={r} />
      <Rows r={r} />
      {r.note && <p className="text-[13.5px] text-ink-3 [overflow-wrap:anywhere]">Note from the assistant, not checked by ETHPS: {r.note}</p>}
      <div className="grid gap-2">
        {/* The checks open only on the user's click, as on every card; the closed line counts any that did not pass. */}
        {r.checks.length > 0 && (
          <Disclosure summary={foldedChecksLabel("Safety checks", r.checks)}>
            <Checks checks={r.checks} />
          </Disclosure>
        )}
        <Technical r={r} />
      </div>
      <Actions r={r} />
    </article>
  );
}

function What({ r }: { r: LimitRecord }) {
  const party = (text: string) => (
    <div className="flex min-w-0 items-center gap-3">
      <Orb address={r.from} size="sm" />
      <div className="min-w-0">
        <p className="text-[16px]/5 font-semibold">{text}</p>
        <p className="text-[13.5px] tracking-[0.01em] text-ink-3 [overflow-wrap:anywhere]">{r.from}</p>
      </div>
    </div>
  );
  const big = (value: string, unit: string) => (
    <p className="font-display text-[44px]/none font-semibold tracking-[-0.02em] [overflow-wrap:anywhere]">
      {value}
      <span className="ml-1.5 text-[0.42em] font-medium tracking-normal text-ink-2">{unit}</span>
    </p>
  );
  const sub = (text: string) => <p className="text-[16px] text-ink-2">{text}</p>;
  if (r.kind === "limit_order") {
    return (
      <div className="grid gap-3">
        {big(amount(r.sellAmountRaw, r.sell.decimals), sellUnit(r))}
        {sub(`for at least ${amount(r.buyAmountRaw, r.buy.decimals)} ${r.buy.symbol}`)}
        {party("Paid out to your account, only if the market reaches your price")}
      </div>
    );
  }
  if (r.kind === "cancel_order") {
    return (
      <div className="grid gap-3">
        {sub(r.orderSummary)}
        {party("Your order")}
      </div>
    );
  }
  return (
    <div className="grid gap-3">
      {big(amount(r.amountRaw, r.token.decimals), r.token.symbol)}
      {party(r.kind === "unwrap" ? "Back to ETH in your account" : "CoW may no longer take this token")}
    </div>
  );
}

function Verdict({ r }: { r: LimitRecord }) {
  if (r.state === "failed" || r.state === "rejected_by_user") {
    const failed = r.state === "failed";
    return <Callout tone={failed ? "negative" : "neutral"} title={failed ? "Stopped" : "Rejected in your wallet"} body={r.error?.message ?? "Nothing more was done."} items={r.error?.details ?? []} alert={failed} />;
  }
  if (r.state === "expired") return <Callout tone="neutral" title="Expired" body="This card was not approved in time, so nothing was done. Ask the assistant again if you still want it." />;
  if (r.state === "cancelled") return <Callout tone="neutral" title="Dismissed" body="Nothing was done." />;
  if (r.state === "running") return <Callout tone="accent" title="In progress" body="Confirm each step in your wallet when it opens. Nothing is signed or sent without your confirmation there." />;
  if (r.state === "done") return r.kind === "limit_order" && r.order ? <OrderStatus r={r} /> : <Callout tone="positive" title="Done" items={r.warnings} />;
  if (r.kind === "limit_order") {
    return (
      <Callout
        tone={r.needsBelowMarketTick ? "caution" : "accent"}
        title={r.needsBelowMarketTick ? "Below the market price: it would fill at once" : "One approval runs every step below"}
        body={`Your wallet will ask you ${promptsText(r)}. The order is public in CoW's order book and fills only at your price or better, until it expires.`}
        items={r.warnings}
      />
    );
  }
  if (r.kind === "cancel_order") {
    return (
      <Callout
        tone="accent"
        title={r.mode === "free" ? "A free request to CoW" : "Final, on-chain"}
        body={r.mode === "free" ? "Your wallet asks you to sign it; no network fee. An order already being filled may still go through." : "A transaction to CoW's settlement contract; it costs a network fee."}
        items={r.warnings}
      />
    );
  }
  return <Callout tone="accent" title="One transaction" body="Your wallet will ask you once. It costs a network fee." items={r.warnings} />;
}

function OrderStatus({ r }: { r: LimitOrderRecord }) {
  const o = r.order!;
  const [label, tone] = ORDER_TEXT[o.status];
  const received = o.boughtRaw
    ? `You received ${amount(o.boughtRaw, r.buy.decimals)} ${r.buy.symbol}${o.boughtVerified ? " (confirmed on-chain)." : " (CoW's figure; not yet confirmed on-chain)."}`
    : "";
  const disagrees = o.apiDisagrees ? "CoW's order book reports something different; the chain decides what is shown here." : "";
  return (
    <>
      <Callout tone={tone === "accent" ? "accent" : tone} title={`Order ${label.toLowerCase()}`} body={[o.note ?? "", received, disagrees].filter(Boolean).join(" ")} items={r.warnings} />
      {o.bookUnreachable && (
        <Callout
          tone="caution"
          title="CoW's order book could not be reached"
          body="The status above is what the blockchain says, which is correct for filled and on-chain cancelled orders. Check your internet connection, then press Check status again in a minute."
        />
      )}
    </>
  );
}

/** Values that need the user's own tick before Approve. */
function Ticks({ r }: { r: LimitRecord }) {
  const limits = useLimitOrders();
  const ticks = requiredTicks(r, limits.outsideWords);
  if (r.state !== "awaiting_user_approval" || !ticks.length) return null;
  const ticked = limits.ticked(r.id);
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 font-semibold">Check these yourself</legend>
      {ticks.map((t) => (
        <TickBox key={t.tick} text={t.text} data-tick={t.tick} checked={ticked.has(t.tick)} onTick={(on) => limits.tick(r.id, t.tick, on)} />
      ))}
    </fieldset>
  );
}

function Rows({ r }: { r: LimitRecord }) {
  const network = { label: "Network", value: NETWORK.name };
  if (r.kind === "cancel_order") return <KeyValues rows={[network, { label: "Network fee", value: r.mode === "free" ? "none" : "yes, for one transaction" }]} />;
  if (r.kind !== "limit_order") return <KeyValues rows={[network]} />;
  const { perSell, perBuy } = pricesOf(r);
  const muted = (text: string) => <span className="text-ink-3"> · {text}</span>;
  const rows: KeyValue[] = [
    {
      label: "Limit price",
      value: (
        <>
          {perSell}
          {muted(perBuy)}
          {r.fromMarket && muted(`${r.fromMarket.percent}% ${r.fromMarket.direction} the Uniswap price when proposed`)}
        </>
      ),
    },
    {
      label: "Market now",
      value:
        r.marketBuyRaw === null ? (
          "unavailable"
        ) : (
          <>
            about {approx(r.marketBuyRaw, r.buy.decimals)} {r.buy.symbol} for this amount on Uniswap now
            {r.belowMarketBps !== null && muted(`your limit is ${(Math.abs(r.belowMarketBps) / 100).toFixed(2)}% ${r.belowMarketBps > 0 ? "below" : "above"}`)}
          </>
        ),
    },
    { label: "Expires", value: <>{new Date(r.validTo * 1000).toLocaleString()}{muted(r.expiry === "month" ? "30 days" : `1 ${r.expiry}`)}</> },
    { label: "Fills", value: "All at once, never in parts" },
    ...(r.sell.fromEth || r.buy.symbol === "WETH" ? [{ label: "ETH", value: r.sell.fromEth ? "Sold as WETH: wrapped first when needed" : "Bought as WETH; unwrap it later if you want ETH" }] : []),
    { label: "Public", value: "Your address, both tokens, the amounts, the price and the expiry, in CoW's order book until it fills or ends" },
    network,
    {
      label: "Network fee",
      value: r.calls.length === 0 ? "none: signing is free" : r.feeEstimateWei !== null ? `about ${approx(r.feeEstimateWei, 18)} ETH for the transactions; signing is free` : "unavailable",
    },
  ];
  return <KeyValues rows={rows} />;
}

function TxLink({ hash }: { hash: string }) {
  const base = NETWORK.blockExplorerUrl;
  if (!base || !TX_HASH.test(hash)) return <>{hash}</>;
  return (
    <>
      {hash}{" "}
      <a href={`${base}/tx/${hash}`} target="_blank" rel="noopener noreferrer" className="underline">
        View on explorer
      </a>
    </>
  );
}

function Technical({ r }: { r: LimitRecord }) {
  const rows: KeyValue[] = [{ label: "From", value: r.from, mono: true }];
  if (r.kind === "limit_order") {
    const m = r.typedData.message;
    rows.push(
      { label: "Order ID", value: r.uid, mono: true },
      { label: "Settlement contract", value: r.typedData.domain.verifyingContract, mono: true },
      { label: "Sell token", value: String(m.sellToken), mono: true },
      { label: "Buy token", value: String(m.buyToken), mono: true },
      { label: "Exact amounts", value: `sell ${r.sellAmountRaw}, receive at least ${r.buyAmountRaw} (smallest units)`, mono: true },
      { label: "Valid until", value: String(r.validTo), mono: true },
      ...r.calls.map((c) => ({ label: c.step === "wrap" ? "Wrap transaction" : "Approval transaction", value: `to ${c.to}, value ${c.value.toString()}, data ${c.data}`, mono: true })),
    );
  }
  if (r.kind === "cancel_order") rows.push({ label: "Order ID", value: r.uid, mono: true });
  if (r.kind === "unwrap" || r.kind === "revoke") rows.push({ label: "Transaction", value: `to ${r.call.to}, data ${r.call.data}`, mono: true });
  for (const s of r.steps) if (s.txHash) rows.push({ label: `${s.label}: transaction`, value: <TxLink hash={s.txHash} />, mono: true });
  rows.push({ label: "Approval digest", value: r.digest, mono: true });
  return (
    <Disclosure summary="Technical details">
      <KeyValues rows={rows} />
    </Disclosure>
  );
}

function Actions({ r }: { r: LimitRecord }) {
  const walletName = useWalletName();
  const limits = useLimitOrders();
  const hint = (text: string) => <p className="text-[13.5px] text-ink-3">{text}</p>;
  if (r.state === "awaiting_user_approval") {
    const needsTick = requiredTicks(r, limits.outsideWords).some((t) => !limits.ticked(r.id).has(t.tick));
    const text = limits.locked
      ? "Wait until the assistant's reply and any open wallet request have finished."
      : needsTick
        ? "Tick the boxes above to continue."
        : `Nothing is signed or sent until you confirm in ${walletName}.`;
    return (
      <div className="grid gap-2.5 text-center">
        <button type="button" className={cx(buttonClass("primary", "lg"), "w-full")} disabled={limits.locked || needsTick} data-action="limit-approve" onClick={() => void limits.approve(r.id, r.digest)}>
          {`Approve and open ${walletName}`}
        </button>
        {hint(text)}
        <Button label="Dismiss" variant="ghost" data-action="limit-dismiss" onClick={() => limits.dismiss(r.id)} className="justify-self-center" />
      </div>
    );
  }
  if (r.kind !== "limit_order" || r.state === "running") return null;
  const checking = limits.checking.has(r.id);
  const live = isLive(r);
  const leftovers = !r.order && r.leftovers ? r.leftovers : null;
  if (!live && !leftovers) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {live && (
        <>
          <Button label={checking ? "Checking…" : "Check status"} size="sm" disabled={checking} data-action="limit-refresh" onClick={() => void limits.check(r.id)} />
          {r.order.status === "open" && (
            <>
              <Button label="Cancel (free)" variant="ghost" size="sm" disabled={limits.locked} data-action="limit-cancel" data-mode="free" onClick={() => void limits.cancel(r.id, "free")} />
              <Button label="Cancel on-chain" variant="ghost" size="sm" disabled={limits.locked} data-action="limit-cancel" data-mode="onchain" onClick={() => void limits.cancel(r.id, "onchain")} />
            </>
          )}
          <span className="ml-auto">{hint(checking ? "Checking CoW's order book and the blockchain…" : r.order.checkedAt ? `Last checked ${timeAgo(r.order.checkedAt)}.` : "")}</span>
        </>
      )}
      {leftovers && leftovers.wrappedRaw !== "0" && <Button label={`Unwrap ${amount(leftovers.wrappedRaw, 18)} WETH`} size="sm" disabled={limits.locked} data-action="limit-cleanup" onClick={() => limits.cleanup(r.id, "unwrap")} />}
      {leftovers && leftovers.approvedRaw !== "0" && <Button label={`Remove CoW's approval for ${r.sell.symbol}`} size="sm" disabled={limits.locked} data-action="limit-cleanup" onClick={() => limits.cleanup(r.id, "revoke")} />}
    </div>
  );
}
