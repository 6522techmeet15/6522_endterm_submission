import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import { Orb } from "@/components/ui/orb";
import { KeyValues } from "@/components/ui/key-values";
import { Stepper } from "@/components/ui/stepper";
import type { Tone } from "@/lib/utils";

// Every building block, with the same examples the old page's helpers are compared against.
const TONES: Tone[] = ["neutral", "accent", "positive", "caution", "negative"];
const ICONS: IconName[] = ["info", "check", "alert", "x", "shield", "copy", "trash", "pencil", "arrowUp", "settings", "paperclip"];
const ADDRESSES = ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-3 rounded-xl border border-hair bg-sheet p-5">
      <h2 className="text-[13px] font-medium text-ink-2">{title}</h2>
      <div className="flex flex-wrap items-start gap-3">{children}</div>
    </section>
  );
}

export function Gallery() {
  const [dialog, setDialog] = useState(false);
  return (
    <main className="mx-auto grid max-w-4xl gap-4 p-6">
      <Section title="Buttons">
        {(["primary", "secondary", "ghost", "caution"] as const).map((v) =>
          (["sm", "md", "lg"] as const).map((s) => <Button key={v + s} label={`${v} ${s}`} variant={v} size={s} />),
        )}
        <Button label="With icon" icon="check" />
        <Button label="Copy address" icon="copy" variant="ghost" iconOnly />
        <Button label="Disabled" variant="primary" disabled />
      </Section>
      <Section title="Badges">
        {TONES.map((t) => (
          <Badge key={t} tone={t}>
            {t}
          </Badge>
        ))}
      </Section>
      <Section title="Callouts">
        <div className="grid w-full gap-3">
          {TONES.map((t) => (
            <Callout key={t} tone={t} title={`A ${t} callout`} body="Body text says what happened." items={["First item", "Second item"]} actions={<Button label="Action" size="sm" />} />
          ))}
        </div>
      </Section>
      <Section title="Key–values">
        <KeyValues
          rows={[
            { label: "Network", value: "Anvil Local · chain 31337" },
            { label: "Approval digest", value: "sha256:abc123", mono: true },
          ]}
        />
      </Section>
      <Section title="Disclosure">
        <Disclosure summary="Safety checks: 15 passed">Hidden content</Disclosure>
        <Disclosure summary="Technical details" open>
          Shown content
        </Disclosure>
      </Section>
      <Section title="Stepper">
        <div className="w-full">
          <Stepper
            steps={[
              { label: "Checked", status: "done" },
              { label: "Your approval", status: "current" },
              { label: "MetaMask", status: "todo" },
              { label: "On chain", status: "failed" },
            ]}
          />
        </div>
      </Section>
      <Section title="Empty states">
        <EmptyState title="Not connected" body="Connect a wallet to continue." actions={<Button label="Connect wallet" variant="primary" />} />
        <EmptyState title="No saved chats" body="Chats are saved on this computer." compact />
      </Section>
      <Section title="Address orbs">
        {ADDRESSES.map((a, i) => (
          <span key={a} className="flex items-center gap-2">
            <Orb address={a} name={["Rahul", "Gita", "Priya", "Mom"][i % 4]} size="lg" />
            <Orb address={a} name={["Rahul", "Gita", "Priya", "Mom"][i % 4]} />
            <Orb address={a} />
            <Orb address={a} size="sm" />
            <Orb address={a} size="xs" />
          </span>
        ))}
      </Section>
      <Section title="Icons">
        {ICONS.map((n) => (
          <span key={n} title={n}>
            <Icon name={n} />
          </span>
        ))}
      </Section>
      <Section title="Dialog">
        <Button label="Open dialog" onClick={() => setDialog(true)} />
        <Dialog open={dialog} onClose={() => setDialog(false)} title="Settings" subtitle="1 of 2 waiting">
          <div className="p-4">Dialog content</div>
        </Dialog>
      </Section>
    </main>
  );
}
