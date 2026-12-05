import { useState, type ReactNode } from "react";
import { Disclosure } from "@/components/ui/disclosure";
import { SettingRow } from "@/components/ui/setting-row";
import { Switch } from "@/components/ui/switch";
import { AccountStatus, InfoTip } from "@/features/automations/components/account-status";
import { AllowanceSetup, AUTOMATIC_RULE, useAutomatic } from "@/features/automations/components/allowance-form";
import { usePermissions } from "@/features/automations/hooks/use-permissions";
import { grantStatus, type PermissionsModel } from "@/features/transfers/lib/permissions";

/**
 * Automatic payments: the switch and its rule, what is still missing, then the session key and the MetaMask
 * permission they are paid from. The key and the permission can be seen, funded and set up before the switch is on.
 */
export function AutomaticPaymentsRow({ onPeople }: { onPeople?: (() => void) | undefined }) {
  const { on, toggle } = useAutomatic();
  const permissions = usePermissions();
  return <AutomaticPaymentsView on={on} onToggle={toggle} permissions={permissions} form={<AllowanceSetup model={permissions} onPeople={onPeople} />} />;
}

/** The row itself, from its state (the dev preview passes sample state). */
export function AutomaticPaymentsView({ on, onToggle, permissions, form }: { on: boolean; onToggle: () => void; permissions: PermissionsModel | null; form: ReactNode }) {
  const toggle = onToggle;
  const parts = (
    <div className="grid gap-7">
      <AccountStatus permissions={permissions} />
      {form}
    </div>
  );
  return (
    <SettingRow
      title="Pay my contacts without asking"
      sub={
        <>
          <span className="font-medium text-ink-2">Automatic payments are {on ? "on" : "off"}.</span>{" "}
          <InfoTip label="When is a transfer paid without a click?">
            <p>{AUTOMATIC_RULE}</p>
          </InfoTip>
        </>
      }
      below={
        <>
          <BothNeeded on={on} model={permissions} />
          {on ? parts : <Disclosure summary="The session key and the MetaMask permission">{parts}</Disclosure>}
        </>
      }
    >
      <Switch on={on} label="Automatic payments" data-action="automation-toggle" onClick={toggle} />
    </SettingRow>
  );
}

/** One line on what is still missing: the switch and an active permission are both needed. */
export function BothNeeded({ on, model }: { on: boolean; model: PermissionsModel | null }) {
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const key = model?.session?.address ?? null;
  const active = model ? model.mine().some((g) => grantStatus(g, model.chainState.get(g.grant.delegationHash), key, now).label === "Active") : false;
  if (on && active) return null;
  const missing = on ? "No permission is active yet" : active ? "The switch is off" : "Both are off";
  return (
    <p className="text-[13.5px] text-ink-3">
      Automatic payments need the switch on and an active permission below. <span className="text-amber">{missing}</span>, so transfers wait for your approval.
    </p>
  );
}
