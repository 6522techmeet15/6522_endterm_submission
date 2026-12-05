import { type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { assetOptions, Field, FIELD_CLASS, Hint, invalidProps } from "@/components/ui/field";
import { Preview, Timeline } from "@/features/automations/components/plan-preview";
import { useCheckedForm, useContactList, useNow } from "@/features/automations/hooks/use-form";
import { useProposal } from "@/features/automations/hooks/use-proposal";
import {
  amountProblem,
  assetOf,
  futureDateProblem,
  localSeconds,
  periodsBetween,
  readAmount,
  recipientProblem,
  resolveAddress,
  sameAddress,
  toLocalInput,
  unitsText,
  type Contact,
} from "@/lib/checks";
import { shortAddress } from "@/lib/format";
import { useAutomations } from "@/providers/services-provider";

const EVERY = [
  ["day", "Every day", 86_400],
  ["week", "Every week", 604_800],
  ["2 weeks", "Every 2 weeks", 1_209_600],
  ["30 days", "Every 30 days (monthly)", 2_592_000],
  ["90 days", "Every 90 days", 7_776_000],
] as const;

/* ------------------------------------------------------------ shared pieces */

/** A recipient as shown in a preview: the contact's name with the short address, or the short address. */
export function partyText(text: string, contacts: readonly Contact[]): string | null {
  const address = resolveAddress(text, contacts);
  if (!address) return null;
  const contact = contacts.find((c) => sameAddress(c.address, address));
  return contact ? `${contact.name} (${shortAddress(address)})` : shortAddress(address);
}

const when = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));

/** The form, what MetaMask will be asked, the button (read before you press it), then the card or why not. */
function FormLayout({ form, preview, submit, result }: { form: ReactNode; preview: ReactNode; submit: ReactNode; result: ReactNode }) {
  return (
    <div className="grid gap-5">
      {form}
      {preview}
      {submit}
      {result && (
        <div className="grid gap-4" aria-live="polite">
          {result}
        </div>
      )}
    </div>
  );
}

function RecipientField({ id, bind, error }: { id: string; bind: object; error: string | null }) {
  const contacts = useContactList();
  return (
    <Field id={id} label="Recipient" error={error}>
      <input id={id} list={`${id}-contacts`} autoComplete="off" spellCheck={false} placeholder="A contact, or a 0x address" className={FIELD_CLASS} {...bind} {...invalidProps(id, error)} />
      <datalist id={`${id}-contacts`}>
        {contacts.map((c) => (
          <option key={c.address} value={c.name}>
            {c.address}
          </option>
        ))}
      </datalist>
    </Field>
  );
}

function AmountTokenFields({ id, amount, token, error }: { id: string; amount: object; token: object; error: string | null }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
      <Field id={`${id}-amount`} label="Amount" error={error}>
        <input id={`${id}-amount`} inputMode="decimal" autoComplete="off" placeholder="0.01" className={FIELD_CLASS} {...amount} {...invalidProps(`${id}-amount`, error)} />
      </Field>
      <Field id={`${id}-token`} label="Token">
        <select id={`${id}-token`} className={FIELD_CLASS} {...token}>
          {assetOptions()}
        </select>
      </Field>
    </div>
  );
}

function DateField({ id, label, bind, error, min, hint }: { id: string; label: string; bind: object; error: string | null; min: string; hint?: string }) {
  return (
    <Field id={id} label={label} error={error} {...(hint ? { hint: <Hint>{hint}</Hint> } : {})}>
      <input id={id} type="datetime-local" min={min} max="9999-12-31T23:59" className={FIELD_CLASS} {...bind} {...invalidProps(id, error)} />
    </Field>
  );
}

/** The tool's arguments: blank fields are left out, so the service asks for what is missing. */
const filled = (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x.trim()]).filter(([, x]) => x !== ""));

function SubmitRow({ busy, label, form }: { busy: boolean; label: string; form: string }) {
  return (
    <div className="grid gap-2">
      <Button label={busy ? "Preparing…" : label} type="submit" form={form} variant="primary" size="lg" disabled={busy} className="w-full" />
      <span className="text-center text-[13.5px] text-ink-3">Nothing is sent yet: you approve it on MetaMask's own screen.</span>
    </div>
  );
}

/* ------------------------------------------------------------------ forms */

export function OnceForm() {
  const automations = useAutomations();
  const contacts = useContactList();
  const now = useNow();
  const p = useProposal();
  const f = useCheckedForm({ recipient: "", amount: "", token: "ETH", date: "" }, (v) => {
    const a = assetOf(v.token);
    return {
      recipient: recipientProblem(v.recipient, contacts),
      amount: amountProblem(v.amount, a.decimals, a.symbol),
      date: futureDateProblem(v.date, now),
    };
  });
  const a = assetOf(f.values.token);
  const amount = readAmount(f.values.amount, a.decimals, a.symbol);
  const amountText = "units" in amount ? unitsText(amount.units, a.decimals, a.symbol) : null;
  const at = f.shown("date") || futureDateProblem(f.values.date, now) ? null : localSeconds(f.values.date);
  const submit = (e: FormEvent<HTMLFormElement>) => f.submit(e, () => void p.run(() => automations.service!.userPort().proposeScheduledPayment(filled(f.values))));
  return (
    <FormLayout
      form={
        <form id="auto-once-form" noValidate className="grid content-start gap-4" onSubmit={submit}>
          <RecipientField id="auto-once-recipient" bind={f.bind("recipient")} error={f.shown("recipient")} />
          <AmountTokenFields id="auto-once" amount={f.bind("amount")} token={f.bind("token")} error={f.shown("amount")} />
          <DateField id="auto-once-date" label="Pay on" bind={f.bind("date")} error={f.shown("date")} min={toLocalInput(now)} />
        </form>
      }
      submit={<SubmitRow busy={p.busy} label="Prepare" form="auto-once-form" />}
      preview={
        <Preview
          drawing={<Timeline count={at ? 1 : 0} start="Now" end={when(at)} />}
          rows={[
            { label: "Pays", value: amountText },
            { label: "To", value: partyText(f.values.recipient, contacts) },
            { label: "On", value: when(at) },
            { label: "Paid by", value: "Anyone with the claim link, or you with Pay now" },
          ]}
          most={amountText && at ? `At most ${amountText}, once.` : null}
        />
      }
      result={p.result}
    />
  );
}

export function RepeatForm() {
  const automations = useAutomations();
  const contacts = useContactList();
  const now = useNow();
  const p = useProposal();
  const f = useCheckedForm({ recipient: "", amount: "", token: "ETH", every: "week", startDate: "", endDate: "" }, (v) => {
    const a = assetOf(v.token);
    const start = v.startDate ? localSeconds(v.startDate) : Math.floor(now / 1000);
    const end = localSeconds(v.endDate);
    return {
      recipient: recipientProblem(v.recipient, contacts),
      amount: amountProblem(v.amount, a.decimals, a.symbol),
      startDate: v.startDate ? futureDateProblem(v.startDate, now) : null,
      endDate: futureDateProblem(v.endDate, now) ?? (start !== null && end !== null && end <= start ? "The end must be after the start." : null),
    };
  });
  const a = assetOf(f.values.token);
  const amount = readAmount(f.values.amount, a.decimals, a.symbol);
  const every = EVERY.find(([v]) => v === f.values.every) ?? EVERY[1];
  const start = f.values.startDate && !futureDateProblem(f.values.startDate, now) ? localSeconds(f.values.startDate) : f.values.startDate ? null : Math.floor(now / 1000);
  const end = futureDateProblem(f.values.endDate, now) ? null : localSeconds(f.values.endDate);
  const count = start !== null && end !== null && end > start ? periodsBetween(start, end, every[2]) : 0;
  const each = "units" in amount ? unitsText(amount.units, a.decimals, a.symbol) : null;
  const total = "units" in amount && count > 0 ? unitsText(amount.units * BigInt(count), a.decimals, a.symbol) : null;
  const submit = (e: FormEvent<HTMLFormElement>) => f.submit(e, () => void p.run(() => automations.service!.userPort().proposeRecurringPayment(filled(f.values))));
  return (
    <FormLayout
      form={
        <form id="auto-repeat-form" noValidate className="grid content-start gap-4" onSubmit={submit}>
          <RecipientField id="auto-repeat-recipient" bind={f.bind("recipient")} error={f.shown("recipient")} />
          <AmountTokenFields id="auto-repeat" amount={f.bind("amount")} token={f.bind("token")} error={f.shown("amount")} />
          <Field id="auto-repeat-every" label="How often">
            <select id="auto-repeat-every" className={FIELD_CLASS} {...f.bind("every")}>
              {EVERY.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
            <DateField id="auto-repeat-start" label="Starts" bind={f.bind("startDate")} error={f.shown("startDate")} min={toLocalInput(now)} hint="Empty: now." />
            <DateField id="auto-repeat-end" label="Ends" bind={f.bind("endDate")} error={f.shown("endDate")} min={f.values.startDate || toLocalInput(now)} />
          </div>
        </form>
      }
      submit={<SubmitRow busy={p.busy} label="Prepare" form="auto-repeat-form" />}
      preview={
        <Preview
          drawing={<Timeline count={count} start={f.values.startDate ? (when(start) ?? "start") : "Now"} end={when(end)} />}
          rows={[
            { label: "Pays", value: each && `${each} ${every[1].toLowerCase().replace(" (monthly)", "")}` },
            { label: "To", value: partyText(f.values.recipient, contacts) },
            { label: "Payments", value: count > 0 ? `Up to ${count}` : null },
            { label: "Paid by", value: "Anyone with the claim link, or you with Pay now" },
          ]}
          most={total ? `At most ${total} in total, never more than ${each} per period.` : null}
        />
      }
      result={p.result}
    />
  );
}
