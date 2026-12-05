import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ExpandRow, ListRow, Rows } from "@/components/ui/list-row";
import { Mark, Orb } from "@/components/ui/orb";
import { PageHeader, Section } from "@/components/ui/section";
import { ActivityLog } from "@/features/activity/components/activity-log";
import { FEATURES } from "@/features/automations/components/feature-mark";
import { ComingUp } from "@/features/automations/components/schedules";
import { WalletRequestCard } from "@/features/automations/components/wallet-request-card";
import { useNameOf } from "@/features/automations/hooks/use-form";
import { awaitsNetwork } from "@/features/automations/lib/automations";
import { LimitOrderCard } from "@/features/limit-orders/components/limit-order-card";
import { kindText } from "@/features/limit-orders/lib/limit-text";
import { itemTitle, type OverlayItem } from "@/features/transfers/lib/approvals";
import { useApprovals, useAutomations, useLimitOrders } from "@/providers/services-provider";

/** Activity: what waits for the user, what is scheduled, and what is done. */
export function ActivityView({ onSend }: { onSend: () => void }) {
  const automations = useAutomations();
  const loading = automations.schedules.loading;
  return (
    <main id="activity-panel" className="flex-1 overflow-auto px-6">
      <div className="beside-deck mx-auto grid w-full max-w-[680px] content-start gap-[34px] pt-9 pb-20">
        <PageHeader title="Activity">
          {automations.service && (
            <Button label={loading ? "Reading MetaMask's permissions…" : "Read MetaMask's permissions again"} icon="refresh" variant="ghost" iconOnly disabled={loading} onClick={() => void automations.refreshSchedules()} />
          )}
        </PageHeader>
        <Waiting />
        <ComingUp onSend={onSend} />
        <ActivityLog />
      </div>
    </main>
  );
}

function markOf(i: OverlayItem): IconName {
  if (i.kind === "held") return "gauge";
  if (i.kind === "group") return "layers";
  if (i.kind === "limit") return "target";
  if (i.kind === "wallet") return FEATURES[i.view.feature].icon;
  return i.review.swap ? "switch" : i.review.approval ? "key" : "lock";
}

/**
 * What the approval window would show, each with Review, then what MetaMask has open now (a request or a
 * limit order's steps): those open to their card, which says what to do in MetaMask.
 */
function Waiting() {
  const approvals = useApprovals();
  const nameOf = useNameOf();
  const automations = useAutomations();
  const limits = useLimitOrders();
  const items = approvals.items();
  const inWallet = automations.service?.requests().filter((v) => v.state === "in_wallet") ?? [];
  const running = limits.records().filter((r) => r.state === "running");
  const count = items.length + inWallet.length + running.length;
  if (!count) return null;
  return (
    <Section title="Waiting for you" count={count} countTone="caution">
      <Rows className="gap-1">
        {items.map((i) => {
          const payee = i.kind === "single" && !i.review.swap && !i.review.approval && !i.review.revoke ? i.review : null;
          return (
            <ListRow
              key={i.key}
              data-waiting={i.key}
              className="bg-amber-soft"
              lead={
                payee ? (
                  <Orb address={payee.recipient} name={payee.recipientName ?? nameOf(payee.recipient)} />
                ) : (
                  <Mark>
                    <Icon name={markOf(i)} />
                  </Mark>
                )
              }
              title={itemTitle(i, nameOf)}
              end={<Button label="Review" variant="primary" size="sm" data-action="review-waiting" data-id={i.key} onClick={() => approvals.open(i.key)} />}
            />
          );
        })}
        {inWallet.map((v) => (
          <ExpandRow
            key={v.requestId}
            lead={
              <Mark>
                <Icon name={FEATURES[v.feature].icon} />
              </Mark>
            }
            title={v.title}
            sub={awaitsNetwork(v) ? "Sent by your wallet, waiting for the network" : "Open in your wallet: approve or reject it there"}
          >
            <WalletRequestCard requestId={v.requestId} framed={false} />
          </ExpandRow>
        ))}
        {running.map((r) => (
          <ExpandRow
            key={r.id}
            lead={
              <Mark>
                <Icon name="target" />
              </Mark>
            }
            title={kindText(r)}
            sub="Its steps are running in your wallet: confirm each one there"
          >
            <LimitOrderCard id={r.id} framed={false} />
          </ExpandRow>
        ))}
      </Rows>
    </Section>
  );
}
