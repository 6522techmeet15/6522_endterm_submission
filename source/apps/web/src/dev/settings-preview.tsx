import { useState } from "react";
import { PageHeader } from "@/components/ui/section";
import { Segmented } from "@/components/ui/segmented";
import { SettingGroup, SettingRow } from "@/components/ui/setting-row";
import { AllowanceForm } from "@/features/automations/components/allowance-form";
import { AutomaticPaymentsView } from "@/features/settings/components/automatic-payments";
import type { StoredGrant } from "@/features/transfers/lib/automation";
import { paymentsCovered, type PermissionsModel } from "@/features/transfers/lib/permissions";
import { Button } from "@/components/ui/button";

// Dev only (?settings-preview): the Settings page's automatic payments with sample data, since the real one
// needs MetaMask. Nothing here talks to a wallet or the network.
const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const KEY = "0xcbDe9c0Fa6D2b3Eb4C2e1a7d9F0b3c4E5a6b5848";
const CONTACTS = [
  { name: "Priya", address: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" },
  { name: "Rahul", address: "0x90f79bf6eb2c4f870365e785982e1f101e93b906" },
  { name: "Mom", address: "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65" },
];
const FEE = 10n ** 15n; // 0.001 ETH of gas money kept ready per payment
const NOW = Math.floor(Date.now() / 1000);

const GRANT = {
  grant: {
    account: USER,
    sessionAccount: KEY,
    delegationHash: "0x01",
    asset: { kind: "native" },
    periodAmount: 10n ** 15n,
    periodSeconds: 86_400,
    startTime: NOW - 3600,
    expiry: NOW + 7 * 86_400,
    payees: [CONTACTS[0]!.address],
  },
  request: {},
  createdAt: 0,
  notes: [],
} as unknown as StoredGrant;

function sampleModel(balance: bigint, granted: boolean): PermissionsModel {
  const chainState = new Map(granted ? [["0x01", { revoked: false, paused: false, available: 10n ** 15n, accountUpgraded: true, accountCode: "0x", codeMismatches: [] }]] : []);
  const idle = async () => undefined;
  return {
    account: USER,
    accountKind: "smart",
    session: { address: KEY },
    sessionBalance: balance,
    feePerPayment: FEE,
    paymentsCovered: paymentsCovered(balance, FEE),
    busy: null,
    message: null,
    chainState,
    tokens: [],
    mine: () => (granted ? [GRANT] : []),
    run: idle,
    refreshBalance: idle,
    refreshGrant: idle,
  } as unknown as PermissionsModel;
}

const STATES = {
  new: { label: "New user", contacts: [] as typeof CONTACTS, balance: 0n, granted: false, on: false },
  low: { label: "Gas running low", contacts: CONTACTS, balance: 15n * 10n ** 14n, granted: true, on: false },
  set: { label: "All set", contacts: CONTACTS, balance: 7n * 10n ** 15n, granted: true, on: true },
} as const;

export function SettingsPreview() {
  const [state, setState] = useState<keyof typeof STATES>("new");
  const s = STATES[state];
  const [on, setOn] = useState<Record<string, boolean>>({});
  const isOn = on[state] ?? s.on;
  const model = sampleModel(s.balance, s.granted);
  return (
    <main className="flex-1 overflow-auto bg-ground px-6">
      <div className="mx-auto grid w-full max-w-[680px] content-start gap-10 pt-9 pb-20">
        <PageHeader title="Settings">
          <Segmented label="Sample state" value={state} onChange={setState} options={(Object.keys(STATES) as (keyof typeof STATES)[]).map((k) => [k, STATES[k].label] as const)} />
        </PageHeader>
        <SettingGroup title="Assistant" icon="chats">
          <SettingRow title="Largest payment it may prepare">
            <Button label="1 ETH" size="sm" />
          </SettingRow>
          <SettingRow title="Daily and weekly budgets" sub="None">
            <Button label="Add" size="sm" />
          </SettingRow>
          <AutomaticPaymentsView
            key={state}
            on={isOn}
            onToggle={() => setOn((m) => ({ ...m, [state]: !isOn }))}
            permissions={model}
            form={<AllowanceForm model={model} contacts={s.contacts} onPeople={() => undefined} />}
          />
        </SettingGroup>
        <SettingGroup title="Privacy" icon="eye">
          <SettingRow title="AI model">
            <span className="text-ink-2">On this computer</span>
          </SettingRow>
        </SettingGroup>
        <SettingGroup title="Wallet" icon="wallet">
          <SettingRow title="MetaMask" sub="0x7099…79C8" />
        </SettingGroup>
        <SettingGroup title="Emergency" icon="siren" stop>
          <SettingRow title="Lock everything" sub="Stops every automation at once.">
            <Button label="Lock" size="sm" variant="caution" />
          </SettingRow>
        </SettingGroup>
      </div>
    </main>
  );
}
