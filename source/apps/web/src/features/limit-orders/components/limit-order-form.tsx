import { useState, type FormEvent } from "react";
import { Button, buttonClass } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { assetOptions, Field, FIELD_CLASS } from "@/components/ui/field";
import { PillSelect } from "@/components/ui/pill-select";
import { NETWORK } from "@/lib/config";
import { cx } from "@/lib/utils";
import { useApprovals, useLimitOrders } from "@/providers/services-provider";

const EXPIRY = [
  ["hour", "1 hour"],
  ["day", "1 day"],
  ["week", "1 week"],
  ["month", "30 days"],
] as const;

/** A limit order without the assistant: every value is typed here by the user, and the card shows below. */
export function LimitOrderForm({ hidden }: { hidden: boolean }) {
  const limits = useLimitOrders();
  const approvals = useApprovals();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ id: string } | { message: string } | null>(null);
  const [sell, setSell] = useState("ETH");
  const [buy, setBuy] = useState("");

  if (limits.unavailable) {
    return (
      <div id="direct-limit-form" hidden={hidden}>
        <Callout tone="neutral" title="Limit orders are not available on this network" body={limits.unavailable} />
      </div>
    );
  }

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget;
    // Blank fields are left out, so the controller asks for what is missing.
    const values = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v !== ""));
    setBusy(true);
    const out = await limits.place(values);
    setOutcome(out);
    setBusy(false);
    // A card was made: clear the amounts so it is not placed twice.
    if ("id" in out) form.reset();
  };

  const label = (value: string) => (value === "ETH" ? NETWORK.currencySymbol : value);
  const buyLabel = buy ? label(buy) : "token";
  const sellLabel = label(sell);
  return (
    <div className="grid gap-5" hidden={hidden}>
      <form id="direct-limit-form" noValidate className="grid gap-5" onSubmit={(e) => void submit(e)}>
        <div className="flex items-center gap-2.5 rounded-[20px] bg-well py-2.5 pr-2.5 pl-[18px] focus-within:ring-2 focus-within:ring-jade">
          <label htmlFor="limit-amount" className="sr-only">
            Amount to sell
          </label>
          <input
            id="limit-amount"
            name="sellAmount"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.1"
            className="w-full min-w-0 flex-1 bg-transparent font-display text-[34px]/[1.1] font-semibold tracking-[-0.02em] outline-none placeholder:text-ink-3/60"
          />
          <PillSelect id="limit-sell" name="sellToken" label="You sell" value={sell} onChange={(e) => setSell(e.target.value)}>
            {assetOptions()}
          </PillSelect>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field id="limit-buy" label="You receive">
            <select id="limit-buy" name="buyToken" value={buy} onChange={(e) => setBuy(e.target.value)} className={FIELD_CLASS}>
              <option value="">Choose</option>
              {assetOptions(false)}
            </select>
          </Field>
          <Field id="limit-expiry" label="Expires after">
            <select id="limit-expiry" name="expiry" defaultValue="week" className={FIELD_CLASS}>
              {EXPIRY.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field id="limit-price" label="Your price">
          <div className="flex gap-2">
            <input id="limit-price" name="limitPrice" inputMode="decimal" autoComplete="off" placeholder="2500" className={cx(FIELD_CLASS, "w-0 flex-1")} />
            <select id="limit-unit" name="priceUnit" aria-label="The price is" className={cx(FIELD_CLASS, "max-w-[60%]")}>
              <option value="buy_per_sell">{`${buyLabel} per 1 ${sellLabel}`}</option>
              <option value="sell_per_buy">{`${sellLabel} per 1 ${buyLabel}`}</option>
            </select>
          </div>
        </Field>
        <p className="text-[13.5px] text-ink-3">Fills on CoW Protocol only at your price or better before it expires, and may never fill. It pays out only to you; the order is public while open.</p>
        <button type="submit" className={cx(buttonClass("primary", "lg"), "w-full")} disabled={busy} data-action="direct-limit-propose">
          {busy ? "Checking…" : "Create limit order"}
        </button>
      </form>
      <div aria-live="polite" className="grid gap-4 empty:hidden">
        {outcome &&
          ("id" in outcome ? (
            <Callout
              tone="accent"
              title="The limit order is waiting for your approval"
              body="Its card is in the approval window. Nothing is signed or sent until you approve it there and confirm in your wallet."
              actions={<Button label="Review" size="sm" data-action="review" data-id={outcome.id} onClick={() => approvals.review(outcome.id)} />}
            />
          ) : (
            <Callout tone="caution" title="No limit order was made" body={outcome.message} alert />
          ))}
      </div>
    </div>
  );
}
