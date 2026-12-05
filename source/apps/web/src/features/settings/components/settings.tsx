import { useEffect, useState, type FormEvent } from "react";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Button } from "@/components/ui/button";
import { StatusMessage, type Message } from "@/components/ui/callout";
import { Icon } from "@/components/ui/icon";
import { PageHeader } from "@/components/ui/section";
import { SettingGroup, SettingRow } from "@/components/ui/setting-row";
import { modelRouteNote, type ModelRoute } from "@/features/chat/lib/chat-loop";
import { SystemTab } from "@/features/system/components/system-tab";
import { CONTROL_TOKEN } from "@/features/system/lib/control";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { AccountRows } from "@/features/settings/components/account-rows";
import { AutomaticPaymentsRow } from "@/features/settings/components/automatic-payments";
import { BudgetsRow } from "@/features/settings/components/budgets";
import { LockEverything } from "@/features/settings/components/lock-everything";
import { formatLimit, parseLimitInput } from "@/features/settings/lib/agent-limit";
import { parsePrivateWords } from "@/features/settings/lib/private-words";
import { AGENT_LIMIT_CEILING_WEI } from "@/lib/config";
import { cx } from "@/lib/utils";
import { useAutomations, useChanges, useServices } from "@/providers/services-provider";

/** Settings as a page. Only these user clicks change the settings; no agent tool can. */
export function SettingsView({ onConnect, onModels, onPeople, onPay }: { onConnect?: () => void; onModels?: () => void; onPeople?: () => void; onPay?: (to: string) => void }) {
  return (
    <main id="settings-page" className="flex-1 overflow-auto px-6">
      <div className="beside-deck mx-auto grid w-full max-w-[680px] content-start gap-10 pt-9 pb-20">
        <PageHeader title="Settings" />
        <SettingsGroups onConnect={onConnect} onModels={onModels} onPeople={onPeople} onPay={onPay} />
      </div>
    </main>
  );
}

function SettingsGroups({ onConnect, onModels, onPeople, onPay }: { onConnect?: (() => void) | undefined; onModels?: (() => void) | undefined; onPeople?: (() => void) | undefined; onPay?: ((to: string) => void) | undefined }) {
  const wallet = useWalletInfo();
  const { core, automation } = useServices();
  useChanges(core.changes);
  const automations = useAutomations();
  const service = automations.service;
  const listed = automations.schedules.list;
  // Listing the schedules also makes the session key on first use, and names the account the lock protects.
  useEffect(() => {
    if (service && !listed) void automations.refreshSchedules();
  }, [automations, service, listed]);
  return (
    <>
      <SettingGroup title="Assistant" id="settings-assistant" icon="chats">
        <LimitRow />
        <BudgetsRow />
        {/* MCP mode has no automatic payments: they need the user's own words, which the page does not see there. */}
        {automation && <AutomaticPaymentsRow onPeople={onPeople} />}
      </SettingGroup>
      <SettingGroup title="Privacy" id="settings-privacy" icon="eye">
        <ModelRow />
        <PrivateWordsRow />
      </SettingGroup>
      <SettingGroup title="Wallet" id="settings-wallet" icon="wallet">
        <AccountRows onConnect={onConnect} />
      </SettingGroup>
      {/* System only when `ethps start` started this page (it hands the page its control token). */}
      {CONTROL_TOKEN && <SystemTab onModels={onModels} onPay={onPay} myAddress={wallet.status === "ready" ? wallet.address : null} />}
      {service && (
        <SettingGroup title="Emergency" id="settings-emergency" icon="siren" stop>
          <LockEverything />
        </SettingGroup>
      )}
    </>
  );
}

function LimitRow() {
  const { core, settings, notice } = useServices();
  useChanges(settings.changes);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [message, setMessage] = useState<Message>(null);
  const current = formatLimit(settings.agentLimitWei);

  const save = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseLimitInput(value, AGENT_LIMIT_CEILING_WEI);
    if (!parsed.ok) return setMessage({ tone: "error", text: parsed.message });
    try {
      core.controller?.setAgentSpendingLimit(parsed.wei);
    } catch (error) {
      return setMessage({ tone: "error", text: toErrorInfo(error).message });
    }
    const changed = parsed.wei !== settings.agentLimitWei;
    const kept = settings.setLimit(parsed.wei);
    const amount = formatLimit(parsed.wei);
    setEditing(false);
    setMessage({ tone: "ok", text: `Saved. The assistant can propose up to ${amount} ETH per transaction.${kept ? "" : " It is not saved, so it lasts until you reload: start the chat server, then reload the page."}` });
    if (changed) notice(`You set the assistant's limit to ${amount} ETH per transaction. Proposals above it are refused, including ones already waiting.`);
  };

  return (
    <SettingRow title="Largest payment it may prepare" below={message && <StatusMessage id="limit-message" message={message} />}>
      {editing ? (
        <form id="limit-form" className="flex items-center gap-1.5" noValidate onSubmit={save} onKeyDown={(e) => e.key === "Escape" && setEditing(false)}>
          <label className="flex h-9 w-36 items-center gap-1.5 rounded-full bg-well px-4 focus-within:ring-2 focus-within:ring-jade">
            <span className="sr-only">Limit in ETH per transaction</span>
            <input
              id="limit-input"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              aria-describedby="limit-message"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="min-w-0 flex-1 bg-transparent text-[14px] outline-none"
            />
            <span className="text-[14px] text-ink-3">ETH</span>
          </label>
          <Button type="submit" label="Save" aria-label="Save limit" variant="primary" size="sm" />
          <Button label="Cancel" variant="ghost" size="sm" onClick={() => setEditing(false)} />
        </form>
      ) : (
        <Button
          label={`${current} ETH`}
          aria-label={`Change the largest payment, now ${current} ETH`}
          size="sm"
          data-action="limit-edit"
          onClick={() => {
            setValue(current);
            setMessage(null);
            setEditing(true);
          }}
        />
      )}
    </SettingRow>
  );
}

const WHERE: Record<ModelRoute, string> = {
  local: "On this computer",
  direct: "At a model company",
  proxy: "At a model company",
  zkapi: "At OpenRouter",
  zkapi_proxy: "At OpenRouter",
  unknown: "Unknown",
};

/** Whether the user's prompts leave this computer, and who can see where they come from. */
function ModelRow() {
  const { model } = useServices();
  useChanges(model.changes);
  const away = model.route !== "local" && model.route !== "unknown";
  return (
    <SettingRow title="AI model" sub={away ? modelRouteNote(model.route) : undefined}>
      <span id="settings-model-route" className="text-ink-2">
        {WHERE[model.route]}
      </span>
    </SettingRow>
  );
}

/** Words a hosted model never sees, as chips; each change is saved on the chat server at once. */
function PrivateWordsRow() {
  const { privateWords, reservedNames } = useServices();
  const [words, setWords] = useState<string[] | null>(null);
  // One word, or a pasted list (one per line).
  const [draft, setDraft] = useState<{ text: string; list: boolean } | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const [removed, setRemoved] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    privateWords
      ?.load()
      .then((saved) => live && setWords(saved))
      .catch(() => live && (setWords([]), setMessage({ tone: "error", text: "The chat server did not answer, so your saved words could not be read. Check that ETHPS is running, then open Settings again." })));
    return () => {
      live = false;
    };
  }, [privateWords]);

  /** Saves the whole list; false when it was refused or not saved. */
  const save = async (next: readonly string[], done?: string): Promise<boolean> => {
    const parsed = parsePrivateWords(next.join("\n"), reservedNames);
    if (!parsed.ok) return (setMessage({ tone: "error", text: parsed.message }), false);
    try {
      await privateWords?.save(parsed.words);
    } catch {
      return (setMessage({ tone: "error", text: "The chat server did not save the words. Check that ETHPS is running, then save again." }), false);
    }
    setWords(parsed.words);
    const count = parsed.words.length;
    setMessage(done === undefined ? { tone: "ok", text: `Saved ${count === 1 ? "1 word" : `${count} words`}.` } : done ? { tone: "ok", text: done } : null);
    return true;
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft?.text.trim()) return setDraft(null);
    setRemoved(null);
    if (await save([...(words ?? []), ...draft.text.split("\n")])) setDraft(null);
  };
  const remove = async (w: string) => {
    if (await save((words ?? []).filter((x) => x !== w), "")) setRemoved(w);
  };

  if (!privateWords) return <SettingRow title="Never show an online AI" sub="This page has no chat server token, so it cannot save private words. Start the page with ./ethps start." />;
  const chip = "inline-flex h-8 items-center gap-1 rounded-full bg-well text-[14px]";
  return (
    <SettingRow
      title="Never show an online AI"
      sub="Contacts are hidden already."
      below={
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            {words === null && <span className={cx(chip, "px-3 text-ink-3")}>Loading…</span>}
            {words?.map((w) => (
              <span key={w} className={cx(chip, "pr-1 pl-3")}>
                {w}
                <button type="button" aria-label={`Remove ${w}`} className="grid size-6 place-items-center rounded-full text-ink-3 hover:bg-hair hover:text-ink" onClick={() => void remove(w)}>
                  <Icon name="x" className="size-3.5" />
                </button>
              </span>
            ))}
            {words !== null && draft === null && (
              <>
                <button type="button" className={cx(chip, "pr-3 pl-2 text-ink-2 hover:text-ink")} onClick={() => (setMessage(null), setDraft({ text: "", list: false }))}>
                  <Icon name="plus" className="size-3.5" />
                  Add
                </button>
                <button type="button" className={cx(chip, "px-3 text-ink-2 hover:text-ink")} data-action="private-words-list" onClick={() => (setMessage(null), setDraft({ text: "", list: true }))}>
                  Paste a list
                </button>
              </>
            )}
            {draft && !draft.list && (
              <form id="private-words-form" noValidate onSubmit={(e) => void add(e)}>
                <input
                  id="private-words-input"
                  aria-label="Private word"
                  aria-describedby="private-words-message"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="A name, a city…"
                  value={draft.text}
                  onChange={(e) => setDraft({ text: e.target.value, list: false })}
                  onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setDraft(null))}
                  onBlur={() => !draft.text.trim() && setDraft(null)}
                  className="h-8 w-44 rounded-full bg-well px-3 text-[14px] outline-none placeholder:text-ink-3 focus-visible:ring-2 focus-visible:ring-jade"
                />
              </form>
            )}
          </div>
          {draft?.list && (
            <form id="private-words-form" noValidate className="grid gap-2" onSubmit={(e) => void add(e)}>
              <label className="text-[14px] text-ink-3" htmlFor="private-words-input">
                One word or name per line
              </label>
              <textarea
                id="private-words-input"
                rows={5}
                autoFocus
                spellCheck={false}
                aria-describedby="private-words-message"
                placeholder={"Sharma\nAcme Corp\nPune"}
                value={draft.text}
                onChange={(e) => setDraft({ text: e.target.value, list: true })}
                className="rounded-[18px] bg-well px-4 py-3 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-jade"
              />
              <div className="flex gap-1.5">
                <Button type="submit" label="Save words" variant="primary" size="sm" />
                <Button label="Cancel" variant="ghost" size="sm" onClick={() => setDraft(null)} />
              </div>
            </form>
          )}
          {removed ? (
            <p role="status" className="flex items-center gap-2 text-[13.5px] text-ink-2">
              Removed “{removed}”.
              <button type="button" className="font-medium text-jade hover:underline" data-action="private-words-undo" onClick={() => void save([...(words ?? []), removed], "").then((ok) => ok && setRemoved(null))}>
                Undo
              </button>
            </p>
          ) : (
            <StatusMessage id="private-words-message" message={message} />
          )}
        </>
      }
    />
  );
}
