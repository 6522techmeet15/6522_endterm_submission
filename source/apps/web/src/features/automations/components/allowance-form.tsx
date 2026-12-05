import { useState, type FormEvent } from "react";
import type { Address } from "#packages/core/wallet/index.js";
import { Callout } from "@/components/ui/callout";
import { Field, FIELD_CLASS, invalidProps } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Orb } from "@/components/ui/orb";
import { ModelMessage } from "@/features/automations/components/account-status";
import { Preview } from "@/features/automations/components/plan-preview";
import { useCheckedForm, useContactList } from "@/features/automations/hooks/use-form";
import type { PermissionForm, PermissionsModel } from "@/features/transfers/lib/permissions";
import { amountProblem, periodsBetween, readAmount, unitsText, type Contact } from "@/lib/checks";
import { NETWORK } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { cx } from "@/lib/utils";
import { useChanges, useServices } from "@/providers/services-provider";

export const AUTOMATIC_RULE =
  "A transfer is paid without a click only if a permission you granted in MetaMask covers it, you typed the amount, the recipient is a contact, and the chat has read no outside content. Everything else still waits for you.";
const PERIODS = { "86400": "day", "604800": "week" } as const;
const WHOLE_DAYS = /^\d+$/;

/** The form that asks MetaMask for the permission, or why it cannot be granted here. */
export function AllowanceSetup({ model, onPeople }: { model: PermissionsModel | null; onPeople?: (() => void) | undefined }) {
  const { wallet } = useServices();
  const contacts = useContactList();
  if (model) return <AllowanceForm model={model} contacts={contacts} onPeople={onPeople} />;
  return !wallet.metaMaskFeatures ? (
    <Callout
      tone="caution"
      title="Needs MetaMask in this browser"
      body={`${wallet.source === "phone" ? "Phone wallets" : (wallet.browserWallet?.name ?? "This wallet")} cannot grant these permissions yet. Connect MetaMask instead to set up automatic payments.`}
    />
  ) : (
    <Callout tone="neutral" title={`Connect MetaMask on ${NETWORK.name}`} body="The permission is granted from your MetaMask account, with the wallet button at the top right." />
  );
}

/** Whether automatic payments are on, and the user's switch for them (it says so in the chat). */
export function useAutomatic() {
  const { settings, notice } = useServices();
  useChanges(settings.changes);
  const on = settings.automaticOn;
  const toggle = () => {
    settings.setAutomatic(!on);
    notice(on ? "Automatic payments are off. Every transfer waits for your approval." : `Automatic payments are on. ${AUTOMATIC_RULE}`);
  };
  return { on, toggle };
}

/** Faded discs where contacts will be, why they are needed, and the way to add one. */
function NoContacts({ onPeople }: { onPeople?: (() => void) | undefined }) {
  return (
    <div className="grid justify-items-start gap-2.5">
      <span className="flex items-center gap-3">
        <span aria-hidden="true" className="flex shrink-0 -space-x-2">
          {["bg-jade/25", "bg-aura-b/40", "bg-aura-c/60"].map((tint) => (
            <span key={tint} className={cx("size-8 rounded-full border-2 border-sheet", tint)} />
          ))}
        </span>
        <span className="text-[14px] text-ink-2">No contacts yet. A permission only pays people you saved.</span>
      </span>
      {onPeople && <Button label="Add a contact" icon="userPlus" size="sm" variant="secondary" onClick={onPeople} />}
    </div>
  );
}

/** The permission form. `contacts` are the saved contacts (the page's own list; the gallery passes samples). */
export function AllowanceForm({ model, contacts, onPeople }: { model: PermissionsModel; contacts: readonly Contact[]; onPeople?: (() => void) | undefined }) {
  const [payees, setPayees] = useState<readonly Address[]>([]);
  const tokenOf = (symbol: string) => model.tokens.find((t) => t.symbol === symbol);
  const f = useCheckedForm({ asset: "ETH", amount: "0.001", period: "86400", days: "7", recipients: "" }, (v) => {
    const token = tokenOf(v.asset);
    const a = token ?? { decimals: 18, symbol: "ETH" };
    const days = Number(v.days);
    return {
      amount: amountProblem(v.amount, a.decimals, a.symbol),
      days: !WHOLE_DAYS.test(v.days.trim()) || days < 1 || days > 365 ? "Type a whole number of days, from 1 to 365." : null,
      recipients:
        payees.length === 0
          ? "Pick at least one contact, or All contacts."
          : token && payees.length > 1
            ? `A ${token.symbol} permission can name one contact at most.`
            : null,
    };
  });
  const v = f.values;
  const a = tokenOf(v.asset) ?? { decimals: 18, symbol: "ETH" };
  const amount = readAmount(v.amount, a.decimals, a.symbol);
  const period = Number(v.period);
  const days = WHOLE_DAYS.test(v.days.trim()) ? Number(v.days) : 0;
  const count = days >= 1 && days <= 365 ? periodsBetween(0, days * 86_400, period) : 0;
  const each = "units" in amount ? unitsText(amount.units, a.decimals, a.symbol) : null;
  const total = "units" in amount && count > 0 ? unitsText(amount.units * BigInt(count), a.decimals, a.symbol) : null;
  const unit = PERIODS[v.period as keyof typeof PERIODS];
  const nameOf = (p: Address) => contacts.find((c) => c.address === p)?.name ?? shortAddress(p);
  const names = payees.length ? (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      {payees.map((p) => (
        <span key={p} className="inline-flex items-center gap-1.5">
          <Orb address={p} name={nameOf(p)} size="xs" />
          {nameOf(p)}
        </span>
      ))}
    </span>
  ) : null;
  const toggle = (address: Address) => setPayees((list) => (list.includes(address) ? list.filter((p) => p !== address) : [...list, address]));
  const allPicked = contacts.length > 0 && contacts.every((c) => payees.includes(c.address as Address));
  const submit = (e: FormEvent<HTMLFormElement>) =>
    f.submit(e, () => {
      const form: PermissionForm = { asset: v.asset, amount: v.amount, periodSeconds: period, days: v.days, payees };
      void model.run("request", () => model.request(form));
    });
  const recipientsError = f.shown("recipients");

  return (
    <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,300px)]">
      <form noValidate className="grid content-start gap-4" onSubmit={submit}>
        <div className="grid grid-cols-2 gap-3">
          <Field id="allowance-amount" label="Up to" error={f.shown("amount")}>
            <input id="allowance-amount" inputMode="decimal" autoComplete="off" className={FIELD_CLASS} {...f.bind("amount")} {...invalidProps("allowance-amount", f.shown("amount"))} />
          </Field>
          <Field id="allowance-asset" label="Asset">
            <select id="allowance-asset" className={FIELD_CLASS} {...f.bind("asset")}>
              <option value="ETH">ETH</option>
              {model.tokens.map((t) => (
                <option key={t.symbol} value={t.symbol}>
                  {t.symbol} (one recipient)
                </option>
              ))}
            </select>
          </Field>
          <Field id="allowance-period" label="Per">
            <select id="allowance-period" className={FIELD_CLASS} {...f.bind("period")}>
              {Object.entries(PERIODS).map(([s, l]) => (
                <option key={s} value={s}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <Field id="allowance-days" label="For how many days" error={f.shown("days")}>
            <input id="allowance-days" type="number" min={1} max={365} step={1} inputMode="numeric" autoComplete="off" className={FIELD_CLASS} {...f.bind("days")} {...invalidProps("allowance-days", f.shown("days"))} />
          </Field>
        </div>
        <fieldset className="grid gap-2" aria-describedby={recipientsError ? "allowance-recipients-error" : undefined}>
          <legend className="mb-1.5 text-[14px] text-ink-3">Only to these contacts</legend>
          {contacts.length === 0 ? (
            <NoContacts onPeople={onPeople} />
          ) : (
            <div className="flex flex-wrap gap-2">
              {contacts.map((c, i) => {
                const picked = payees.includes(c.address as Address);
                return (
                  <label key={c.address} className={cx("inline-flex h-10 cursor-pointer items-center gap-2 rounded-full pr-3.5 pl-1.5 text-[14px] transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-jade", picked ? "bg-jade-soft text-jade" : "bg-well hover:bg-hair")}>
                    <input type="checkbox" name={i === 0 ? "recipients" : undefined} className="sr-only" checked={picked} onChange={() => toggle(c.address as Address)} />
                    <span className="relative">
                      <Orb address={c.address} name={c.name} size="xs" />
                      {picked && (
                        <span className="absolute -right-1 -bottom-1 grid size-4 animate-pop place-items-center rounded-full bg-jade text-on-action ring-2 ring-sheet">
                          <Icon name="check" className="size-2.5" />
                        </span>
                      )}
                    </span>
                    {c.name}
                    <span className="text-[13px] text-ink-3">{shortAddress(c.address)}</span>
                  </label>
                );
              })}
            </div>
          )}
        </fieldset>
        {contacts.length > 1 && (
          <label className="flex items-start gap-2 text-[13.5px] text-ink-2">
            <input type="checkbox" className="mt-1 accent-jade" checked={allPicked} onChange={() => setPayees(allPicked ? [] : contacts.map((c) => c.address as Address))} />
            All contacts. Only the ones saved now: a contact added later is not included.
          </label>
        )}
        {recipientsError && (
          <p id="allowance-recipients-error" className="text-[13.5px] text-coral">
            {recipientsError}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button type="submit" label="Ask MetaMask for this permission" variant="primary" disabled={model.busy !== null || !model.session} />
          <span className="text-[13.5px] text-ink-3">{model.session ? "You can revoke it at any time. ETHPS never uses more than you ask for here." : "Create the session key first (above)."}</span>
        </div>
        <ModelMessage model={model} scope="request" />
      </form>
      <Preview
        drawing={<p className={cx("font-display text-[26px]/8 font-semibold tracking-[-0.02em]", !each && "text-ink-3")}>{each ? `${each} a ${unit}` : "—"}</p>}
        rows={[
          { label: "For", value: days >= 1 && days <= 365 ? `${days} day${days === 1 ? "" : "s"}` : null },
          { label: "To", value: names },
        ]}
        // The enforcer resets the cap every period and drops what was not sent, so the total is only reached by using all of every period.
        most={each && total ? `Never more than ${each} in one ${unit}. What isn't sent doesn't carry over to the next ${unit}, so ${total} is the most over all ${days} days.` : null}
      />
    </div>
  );
}
