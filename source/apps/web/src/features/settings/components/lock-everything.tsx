import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, FIELD_CLASS, Hint, invalidProps } from "@/components/ui/field";
import { SettingRow } from "@/components/ui/setting-row";
import { partyText } from "@/features/automations/components/setup-forms";
import { useCheckedForm, useContactList } from "@/features/automations/hooks/use-form";
import { useProposal } from "@/features/automations/hooks/use-proposal";
import { recipientProblem, resolveAddress, sameAddress } from "@/lib/checks";
import { cx } from "@/lib/utils";
import { useAutomations } from "@/providers/services-provider";

/** The panic button: one MetaMask confirmation takes back every approval and permission, and can move the balances to a backup address. */
export function LockEverything() {
  const automations = useAutomations();
  const contacts = useContactList();
  const p = useProposal();
  const [open, setOpen] = useState(false);
  const own = automations.schedules.list?.account ?? null;
  const f = useCheckedForm({ backupAddress: "" }, (v) => ({
    backupAddress: !v.backupAddress.trim()
      ? null
      : (recipientProblem(v.backupAddress, contacts, "backup") ??
        (sameAddress(resolveAddress(v.backupAddress, contacts), own) ? "This is the account you are protecting. Pick another address you control." : null)),
  }));
  const backup = f.values.backupAddress.trim() && !f.shown("backupAddress") ? partyText(f.values.backupAddress, contacts) : null;
  const submit = (e: FormEvent<HTMLFormElement>) =>
    f.submit(e, () => {
      const backupAddress = f.values.backupAddress.trim();
      void p.run(() => automations.service!.userPort().proposePanicButton(backupAddress ? { backupAddress } : {}));
    });
  const error = f.shown("backupAddress");
  const steps = [
    "Every token approval goes back to 0.",
    "Every permission is turned off.",
    backup ? `Your balances move to ${backup}, checked like any transfer.` : "With a backup address, your balances move there too.",
  ];
  return (
    <SettingRow
      title="Lock everything"
      sub="If your wallet or a site you used may be compromised: one confirmation in your wallet shuts every door at once."
      below={
        <>
          {/* What it does is always in view, so it can be found in a hurry. */}
          <ol className="grid gap-1.5 text-[14.5px]">
            {steps.map((s, i) => (
              <li key={i} className={cx("grid grid-cols-[22px_minmax(0,1fr)]", i === 2 && !backup && "text-ink-3")}>
                <span className={cx("font-semibold", i === 2 && !backup ? "text-ink-3" : "text-coral")}>{i + 1}</span>
                {s}
              </li>
            ))}
          </ol>
          {open && !p.requestId && (
            <form noValidate className="grid gap-4" onSubmit={submit}>
              <Field id="auto-panic-backup" label="Backup address (optional)" error={error} hint={<Hint>An address you control, or one of your contacts.</Hint>}>
                <input id="auto-panic-backup" autoComplete="off" spellCheck={false} placeholder="0x…" className={FIELD_CLASS} {...f.bind("backupAddress")} {...invalidProps("auto-panic-backup", error)} />
              </Field>
              <div className="flex flex-wrap gap-1.5">
                <Button label={p.busy ? "Preparing…" : "Prepare the lock"} type="submit" variant="danger" size="sm" disabled={p.busy} data-action="panic-prepare" />
                <Button label="Cancel" variant="ghost" size="sm" onClick={() => setOpen(false)} />
              </div>
            </form>
          )}
          {open && p.result && <div aria-live="polite">{p.result}</div>}
          {open && p.requestId && (
            <div className="flex flex-wrap gap-1.5">
              <Button label="Prepare again" size="sm" variant="ghost" onClick={p.reset} />
              <Button label="Close" size="sm" variant="ghost" onClick={() => (p.reset(), setOpen(false))} />
            </div>
          )}
        </>
      }
    >
      {!open && <Button label="Lock" variant="danger" size="sm" data-action="panic-start" onClick={() => setOpen(true)} />}
    </SettingRow>
  );
}
