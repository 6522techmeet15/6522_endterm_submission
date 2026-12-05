import { formatUnits } from "ethers";
import { useEffect, useState, type FormEvent } from "react";
import type { Budget, BudgetWindow } from "#packages/core/permissions/index.js";
import { budgetAsset, sameBudget } from "#packages/core/permissions/index.js";
import type { BudgetUsage } from "#packages/core/controller/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Button } from "@/components/ui/button";
import { StatusMessage, type Message } from "@/components/ui/callout";
import { assetOptions, FIELD_CLASS } from "@/components/ui/field";
import { SettingRow } from "@/components/ui/setting-row";
import { MAX_BUDGETS, parseBudgetInput } from "@/features/settings/lib/budgets";
import { NETWORK, TOKENS } from "@/lib/config";
import { cx } from "@/lib/utils";
import { useChanges, useServices } from "@/providers/services-provider";

const WINDOW_LABEL: Record<BudgetWindow, string> = { day: "a day", week: "a week" };
const USED_SPAN: Record<BudgetWindow, string> = { day: "in the last 24 hours", week: "in the last 7 days" };

/** "ETH" or a trusted token's symbol, with the decimals and the address a budget uses. */
function assetOf(choice: string): { asset: Budget["asset"]; decimals: number; symbol: string } | null {
  if (choice === "ETH") return { asset: "ETH", decimals: 18, symbol: NETWORK.currencySymbol };
  const token = TOKENS.find((t) => t.symbol === choice);
  return token ? { asset: budgetAsset(token.address), decimals: token.decimals, symbol: token.symbol } : null;
}

/** A saved budget before the wallet is connected: nothing is counted yet, so `used` is null. */
type BudgetRow = Omit<BudgetUsage, "used" | "left"> & { readonly used: string | null; readonly left: string | null };

/** The saved budgets as rows, for when there is no controller to count against yet. */
function savedRows(budgets: readonly Budget[]): BudgetRow[] {
  return budgets.map((b) => {
    const token = b.asset === "ETH" ? null : TOKENS.find((t) => budgetAsset(t.address) === b.asset);
    const decimals = b.asset === "ETH" ? 18 : (token?.decimals ?? 0);
    const symbol = b.asset === "ETH" ? NETWORK.currencySymbol : (token?.symbol ?? null);
    const limit = formatUnits(b.amount, decimals).replace(/\.0$/, "");
    return { asset: b.asset, symbol, window: b.window, limit, used: null, left: null, nextReleaseAt: null };
  });
}

/** Each budget with what is used now, read again when a payment changes and every minute. */
function useBudgetUsage(): BudgetRow[] {
  const { core, settings } = useServices();
  const coreVersion = useChanges(core.changes);
  const settingsVersion = useChanges(settings.changes);
  const [usage, setUsage] = useState<BudgetUsage[]>(() => core.controller?.budgetUsage() ?? []);
  useEffect(() => {
    const controller = core.controller;
    if (!controller) return;
    const read = () => setUsage(controller.budgetUsage());
    read();
    const off = controller.subscribe(read);
    const timer = setInterval(read, 60_000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [core, coreVersion, settingsVersion]);
  return core.controller ? usage : savedRows(settings.budgets);
}

/**
 * Daily and weekly spending budgets (#108): at most this much of an asset in a rolling day or week,
 * over everything the app sends. Only these clicks change them; the assistant can only read them.
 */
export function BudgetsRow() {
  const { core, settings, notice } = useServices();
  const usage = useBudgetUsage();
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  const apply = (next: readonly Budget[], done: string): boolean => {
    try {
      core.controller?.setSpendingBudgets(next);
    } catch (error) {
      setMessage({ tone: "error", text: toErrorInfo(error).message });
      return false;
    }
    const kept = settings.setBudgets(next);
    setMessage({ tone: "ok", text: `${done}${kept ? "" : " Browser storage is blocked, so this lasts until you reload."}` });
    notice(done);
    return true;
  };

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const chosen = assetOf(String(form.get("asset") ?? ""));
    const window = form.get("window") === "week" ? "week" : "day";
    if (!chosen) return setMessage({ tone: "error", text: "Choose ETH or a token from the list." });
    const parsed = parseBudgetInput(String(form.get("amount") ?? ""), chosen.decimals, chosen.symbol);
    if (!parsed.ok) return setMessage({ tone: "error", text: parsed.message });
    const budget: Budget = { asset: chosen.asset, window, amount: parsed.amount };
    const others = settings.budgets.filter((b) => !sameBudget(b, budget));
    if (others.length >= MAX_BUDGETS) return setMessage({ tone: "error", text: `You can set at most ${MAX_BUDGETS} budgets. Remove one first.` });
    if (apply([...others, budget], `You set a budget of ${String(form.get("amount")).trim()} ${chosen.symbol} ${WINDOW_LABEL[window]}. Payments that would go over it are refused, including ones already waiting.`)) setAdding(false);
  };

  const remove = (u: BudgetRow) => {
    apply(
      settings.budgets.filter((b) => !sameBudget(b, u)),
      `You removed the budget of ${u.limit} ${u.symbol ?? "tokens"} ${WINDOW_LABEL[u.window]}.`,
    );
  };

  return (
    <SettingRow
      title="Daily and weekly budgets"
      sub={usage.length === 0 && !adding ? "None" : undefined}
      below={
        (usage.length > 0 || adding || message) && (
          <>
            {usage.length > 0 && (
              <ul id="budget-list" className="grid gap-1">
                {usage.map((u) => (
                  <li key={`${u.asset}-${u.window}`} data-budget={`${u.asset}:${u.window}`} className="flex items-center gap-3">
                    <div className="grid min-w-0 flex-1 gap-px">
                      <span>
                        {u.limit} {u.symbol ?? "(token not on the list)"} {WINDOW_LABEL[u.window]}
                      </span>
                      <span className="text-[13.5px] text-ink-3">
                        {u.used === null
                          ? "Counted once your wallet is connected."
                          : `${u.used} used ${USED_SPAN[u.window]}, ${u.left} left${u.nextReleaseAt ? ` · room frees up from ${new Date(u.nextReleaseAt).toLocaleString()}` : ""}`}
                      </span>
                    </div>
                    <Button label="Remove" aria-label={`Remove the budget of ${u.limit} ${u.symbol ?? "tokens"} ${WINDOW_LABEL[u.window]}`} size="sm" variant="ghost" onClick={() => remove(u)} />
                  </li>
                ))}
              </ul>
            )}
            {adding && (
              <form id="budget-form" className="grid gap-3" noValidate onSubmit={save}>
                <p className="text-[14px] text-ink-2">
                  Counts everything the app sends in the last 24 hours or 7 days, including the network fees you pay, so a payment you approve yourself must leave room for its fee. An automatic payment's fee is paid by the app's own key and does not count. A payment that would go over stops, even one you approved.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="sr-only" htmlFor="budget-amount">
                    Budget amount
                  </label>
                  <input id="budget-amount" name="amount" inputMode="decimal" autoComplete="off" spellCheck={false} placeholder="Amount" autoFocus aria-describedby="budget-message" className={cx(FIELD_CLASS, "w-32")} />
                  <label className="sr-only" htmlFor="budget-asset">
                    Asset
                  </label>
                  <select id="budget-asset" name="asset" className={FIELD_CLASS}>
                    {assetOptions()}
                  </select>
                  <label className="sr-only" htmlFor="budget-window">
                    Period
                  </label>
                  <select id="budget-window" name="window" className={FIELD_CLASS}>
                    <option value="day">per day</option>
                    <option value="week">per week</option>
                  </select>
                </div>
                <div className="flex gap-1.5">
                  <Button type="submit" label="Save budget" variant="primary" size="sm" />
                  <Button label="Cancel" variant="ghost" size="sm" onClick={() => setAdding(false)} />
                </div>
              </form>
            )}
            {message && <StatusMessage id="budget-message" message={message} />}
          </>
        )
      }
    >
      {!adding && (
        <Button
          label="Add"
          aria-label="Add a budget"
          size="sm"
          onClick={() => {
            setMessage(null);
            setAdding(true);
          }}
        />
      )}
    </SettingRow>
  );
}
