import type { LimitOrderRecord } from "#packages/core/limit/index.js";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";
import { ExpandRow } from "@/components/ui/list-row";
import { Mark } from "@/components/ui/orb";
import { LimitOrderCard } from "@/features/limit-orders/components/limit-order-card";
import { amount, badgeOf, isLive, sellUnit } from "@/features/limit-orders/lib/limit-text";
import { clockTime, shortDate } from "@/lib/format";
import { cx } from "@/lib/utils";

/**
 * A placed limit order as one row: open ones under Coming up (until when, and for how much), finished
 * ones under Done (when, and what came back). It opens to its full card with Check status and Cancel.
 */
export function LimitRow({ r }: { r: LimitOrderRecord }) {
  const live = isLive(r);
  const [badge, tone] = badgeOf(r);
  const sold = `${amount(r.sellAmountRaw, r.sell.decimals)} ${sellUnit(r)}`;
  const filled = r.order?.status === "filled";
  const got = filled && r.order?.boughtRaw ? `+${amount(r.order.boughtRaw, r.buy.decimals)} ${r.buy.symbol}` : null;
  return (
    <ExpandRow
      data-limit-id={r.id}
      lead={
        <Mark>
          <Icon name="target" />
        </Mark>
      }
      title={`Sell ${sellUnit(r)} for ${r.buy.symbol}`}
      sub={live ? `${r.order?.status === "settling" ? "Being filled" : "Waits for your price"} · ends ${shortDate(r.validTo * 1000)}` : clockTime(r.createdAt)}
      value={got ?? <span className={cx(!live && !filled && "text-ink-3")}>{sold}</span>}
      valueSub={got ? `−${sold}` : live ? `for at least ${amount(r.buyAmountRaw, r.buy.decimals)} ${r.buy.symbol}` : undefined}
      end={!live && !filled ? <Badge tone={tone}>{badge}</Badge> : undefined}
    >
      <LimitOrderCard id={r.id} framed={false} />
    </ExpandRow>
  );
}
