import { useState } from "react";
import type { StoredGrant } from "@/features/transfers/lib/automation";
import { Badge } from "@/components/ui/badge";
import { Button, ConfirmButton } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { KeyValues, type KeyValue } from "@/components/ui/key-values";
import { ExpandRow } from "@/components/ui/list-row";
import { Mark } from "@/components/ui/orb";
import { FEATURES } from "@/features/automations/components/feature-mark";
import { useNameOf } from "@/features/automations/hooks/use-form";
import { amountText, grantStatus, periodName, type PermissionsModel } from "@/features/transfers/lib/permissions";
import { shortAddress, shortDate } from "@/lib/format";

/** A saved permission's status that needs nothing more. */
export const PAST_GRANT = new Set(["Ended", "Revoked"]);

/** What this period still allows, from the saved permission's on-chain state. */
export function grantRows(model: PermissionsModel | null, stored: StoredGrant | null): KeyValue[] {
  if (!model || !stored) return [];
  const chain = model.chainState.get(stored.grant.delegationHash);
  const rows: KeyValue[] = [];
  if (typeof chain === "object" && !chain.revoked) rows.push({ label: "Left this period", value: amountText(stored.grant.asset, chain.available) });
  if (stored.notes.length) rows.push({ label: "Notes", value: <span className="text-amber">{stored.notes.join(" ")}</span> });
  return rows;
}

/** A permission granted to the session key (automatic payments, and scheduled payments inside it). */
/** An automatic-payment permission saved here that MetaMask did not list: revoked with one transaction from the wallet. */
export function GrantRow({ stored, model }: { stored: StoredGrant; model: PermissionsModel }) {
  const nameOf = useNameOf();
  const { grant } = stored;
  const chain = model.chainState.get(grant.delegationHash);
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const status = grantStatus(stored, chain, model.session?.address ?? null, now);
  const busy = model.busy !== null;
  const name = (a: string) => nameOf(a) ?? shortAddress(a);
  const live = typeof chain === "object" && !chain.revoked && status.label !== "Ended";
  return (
    <ExpandRow
      data-grant={grant.delegationHash}
      lead={
        <Mark>
          <Icon name={FEATURES.agent_spend_limit.icon} />
        </Mark>
      }
      title="Automatic payments"
      sub={`Per ${periodName(grant.periodSeconds)} · until ${shortDate(grant.expiry * 1000)}`}
      value={amountText(grant.asset, grant.periodAmount)}
      end={status.tone !== "positive" ? <Badge tone={status.tone}>{status.label}</Badge> : undefined}
    >
      <KeyValues
        rows={[
          { label: "Recipients", value: grant.payees.length ? grant.payees.map(name).join(", ") : <span className="text-amber">Anyone</span> },
          { label: "Ends", value: new Date(grant.expiry * 1000).toLocaleString() },
          ...(typeof chain === "string" ? [{ label: "Check failed", value: <span className="text-amber">{chain}</span> }] : []),
          ...grantRows(model, stored),
        ]}
      />
      <div className="flex flex-wrap gap-2">
        {live && <ConfirmButton label="Revoke" question="Your wallet sends one transaction that ends this permission for good." disabled={busy} onConfirm={() => void model.run("grants", () => model.revoke(stored))} />}
        <Button label="Refresh" size="sm" variant="ghost" disabled={busy} onClick={() => void model.refreshGrant(stored)} />
        <ConfirmButton label="Forget" question={live ? "It stays valid on-chain until it ends or you revoke it." : "Removes it from this list."} disabled={busy} onConfirm={() => model.forget(stored)} />
      </div>
    </ExpandRow>
  );
}
