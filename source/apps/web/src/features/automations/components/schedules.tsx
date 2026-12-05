import { useEffect, useState } from "react";
import type { ScheduleView } from "#packages/core/automations/index.js";
import type { StoredGrant } from "@/features/transfers/lib/automation";
import { Badge } from "@/components/ui/badge";
import { Button, ConfirmButton, CopyButton } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Disclosure } from "@/components/ui/disclosure";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { KeyValues } from "@/components/ui/key-values";
import { ExpandRow, Rows } from "@/components/ui/list-row";
import { Mark, Orb } from "@/components/ui/orb";
import { Section } from "@/components/ui/section";
import { ModelMessage } from "@/features/automations/components/account-status";
import { FEATURES, type FeatureKey } from "@/features/automations/components/feature-mark";
import { GrantRow, grantRows, PAST_GRANT } from "@/features/automations/components/grant-row";
import { useNameOf } from "@/features/automations/hooks/use-form";
import { usePermissions } from "@/features/automations/hooks/use-permissions";
import { canCancelTicket, canPayNow, canRevoke, canShareClaimLink, scheduleGlance } from "@/features/automations/lib/schedules";
import { LimitRow } from "@/features/limit-orders/components/limit-orders-panel";
import { isLive } from "@/features/limit-orders/lib/limit-text";
import { grantStatus, type PermissionsModel } from "@/features/transfers/lib/permissions";
import { NETWORK } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import type { Tone } from "@/lib/utils";
import { useAutomations, useChanges, useLimitOrders, useServices } from "@/providers/services-provider";

const STATUS: Record<ScheduleView["status"], [string, Tone]> = {
  not_started: ["Not started", "neutral"],
  active: ["Active", "positive"],
  paid: ["Paid", "positive"],
  expired: ["Ended", "neutral"],
  revoked: ["Revoked", "neutral"],
  unknown: ["Unknown", "caution"],
};

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const OVER = new Set<ScheduleView["status"]>(["paid", "expired", "revoked"]);

/**
 * Activity → Coming up: every permission the connected account granted, and the limit orders still open.
 * MetaMask's list is merged with the automatic-payment permissions saved in this browser, so the same
 * permission shows once. Ended and revoked ones are folded away at the end.
 */
export function ComingUp({ onSend }: { onSend: () => void }) {
  const automations = useAutomations();
  const limits = useLimitOrders();
  const { core } = useServices();
  useChanges(core.changes);
  const permissions = usePermissions();
  const { list, error } = automations.schedules;
  const service = automations.service;
  useEffect(() => {
    if (service && !list) void automations.refreshSchedules();
  }, [automations, service, list]);
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const grants = permissions?.mine() ?? [];
  const schedules = list?.schedules ?? [];
  // Saved permissions MetaMask did not list (an older MetaMask, or it did not answer).
  const unlisted = list ? grants.filter((g) => !schedules.some((s) => sameId(s.permissionId, g.grant.delegationHash))) : [];
  const grantOver = (g: StoredGrant) => PAST_GRANT.has(grantStatus(g, permissions?.chainState.get(g.grant.delegationHash), permissions?.session?.address ?? null, now).label);
  const rows = [
    ...schedules.map((s) => ({
      over: OVER.has(s.status),
      node: <ScheduleRow key={s.permissionId} s={s} grant={grants.find((g) => sameId(g.grant.delegationHash, s.permissionId)) ?? null} model={permissions} now={now} />,
    })),
    ...(permissions ? unlisted.map((g) => ({ over: grantOver(g), node: <GrantRow key={g.grant.delegationHash} stored={g} model={permissions} /> })) : []),
  ];
  const running = rows.filter((r) => !r.over);
  const past = rows.filter((r) => r.over);
  const orders = limits.unavailable ? [] : limits.records().filter(isLive).reverse();
  const empty = running.length === 0 && orders.length === 0;
  return (
    <Section title="Coming up" count={running.length + orders.length}>
      {error && <Callout tone="negative" title={error} alert />}
      {limits.unavailable && <p className="text-[13.5px] text-ink-3">Limit orders are not available on this network: {limits.unavailable}</p>}
      {!empty && (
        <Rows>
          {running.map((r) => r.node)}
          {orders.map((r) => (
            <LimitRow key={r.id} r={r} />
          ))}
        </Rows>
      )}
      {empty && (!service || list) && (
        <EmptyState
          compact
          title={past.length ? "Nothing running" : "Nothing scheduled"}
          {...(!service ? { body: core.error ?? "Connect MetaMask to see your scheduled payments." } : {})}
          actions={<Button label="Schedule a payment" icon="calendar" size="sm" onClick={onSend} />}
        />
      )}
      {list && list.unreadable > 0 && rows.length > 0 && <p className="text-[13.5px] text-ink-3">{`${list.unreadable} permission(s) MetaMask listed could not be read by the app.`}</p>}
      {past.length > 0 && (
        <Disclosure summary={`Ended and revoked (${past.length})`}>
          <Rows>{past.map((r) => r.node)}</Rows>
        </Disclosure>
      )}
      {permissions && <ModelMessage model={permissions} scope="grants" />}
    </Section>
  );
}

/** Which period of the permission this is, as a thin bar; in words for screen readers and on hover. */
function PeriodBar({ at, of }: { at: number; of: number }) {
  const label = `Period ${at} of ${of}`;
  return (
    <svg viewBox="0 0 72 4" className="mt-1.5 ml-auto block h-1 w-[72px]" role="img" aria-label={label}>
      <title>{label}</title>
      <rect width="72" height="4" rx="2" className="fill-well" />
      <rect width={(72 * at) / of} height="4" rx="2" className="fill-jade" />
    </svg>
  );
}

function ScheduleRow({ s, grant, model, now }: { s: ScheduleView; grant: StoredGrant | null; model: PermissionsModel | null; now: number }) {
  const automations = useAutomations();
  const nameOf = useNameOf();
  const note = automations.schedules.notes.get(s.permissionId.toLowerCase());
  const busy = automations.busy === s.permissionId;
  // A revoke is with MetaMask, on its way, or confirmed: no second one, and nothing left to pay or share.
  const revoking = automations.revoking(s.permissionId);
  const feature: FeatureKey = s.feature ?? (grant ? "agent_spend_limit" : "permission");
  const p = s.permission;
  const glance = scheduleGlance(p, now);
  const one = p.payees.length === 1 ? p.payees[0]! : null;
  const title = p.kind === "unknown" ? s.title : one ? (nameOf(one) ?? shortAddress(one)) : p.payees.length ? p.payees.map((a) => nameOf(a) ?? shortAddress(a)).join(", ") : FEATURES[feature].label;
  const [status, tone] = STATUS[s.status];
  return (
    <ExpandRow
      data-permission={s.permissionId}
      lead={
        one ? (
          <Orb address={one} name={nameOf(one)} />
        ) : (
          <Mark>
            <Icon name={FEATURES[feature].icon} />
          </Mark>
        )
      }
      title={title}
      sub={glance.line ? `${FEATURES[feature].label} · ${glance.line}` : FEATURES[feature].label}
      value={glance.amount}
      valueSub={glance.period && glance.period.at > 0 ? <PeriodBar {...glance.period} /> : undefined}
      end={
        <>
          {/* A payment that is due can be paid from the row itself; the button does not open the row. */}
          {!revoking && canPayNow(s) && (
            <Button
              label={busy ? "Paying…" : "Pay now"}
              variant="primary"
              size="sm"
              disabled={automations.locked}
              onClick={(e) => {
                e.preventDefault();
                void automations.payNow(s);
              }}
            />
          )}
          {s.status !== "active" && s.status !== "not_started" && <Badge tone={tone}>{status}</Badge>}
        </>
      }
    >
      {p.kind === "unknown" || s.title === title ? null : <p className="font-medium">{s.title}</p>}
      <KeyValues rows={[...s.details.map((d) => ({ label: d.label, value: d.value })), ...grantRows(model, grant)]} />
      {note && <Callout tone={note.tone} title={note.text} {...(note.hash && NETWORK.blockExplorerUrl ? { body: `${NETWORK.blockExplorerUrl}/tx/${note.hash}` } : {})} />}
      {!revoking && (canPayNow(s) || canRevoke(s) || canShareClaimLink(s) || canCancelTicket(s)) && (
        <div className="flex flex-wrap gap-2">
          {canRevoke(s) && <Button label={busy ? "Your wallet is open" : "Revoke"} size="sm" disabled={automations.locked} onClick={() => void automations.revoke(s.permissionId)} />}
          {canCancelTicket(s) && (
            <ConfirmButton
              label={busy ? "Cancelling…" : "Cancel"}
              question={s.ticket?.shared ? "Its claim link was copied, so the app's own key turns it off on the network and pays the small fee. MetaMask does not open." : "Its claim link was never copied, so the app deletes it. Nothing is sent."}
              disabled={automations.locked}
              onConfirm={() => void automations.cancelTicket(s)}
            />
          )}
          {canShareClaimLink(s) && <CopyButton label="Copy claim link" value={s.claimLink!} size="sm" {...(s.ticket ? { onCopied: () => automations.shared(s.permissionId) } : {})} />}
        </div>
      )}
    </ExpandRow>
  );
}
