import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Disclosure } from "@/components/ui/disclosure";
import { Field, FIELD_CLASS, Hint } from "@/components/ui/field";
import { SettingGroup, SettingRow } from "@/components/ui/setting-row";
import { Switch } from "@/components/ui/switch";
import { PrivateWindowRow } from "@/features/system/components/private-window";
import { ZkapiSection } from "@/features/system/components/zkapi-client";
import { createControlClient, type ControlAction, type ControlClient, type SwitchStep, type SystemStatus } from "@/features/system/lib/control";
import { browserStorage, forgetNetworkKey } from "@/lib/config";
import { cx } from "@/lib/utils";

const defaultClient = createControlClient();

/** Polls the control server: every 3 s, every second while a change runs or after one was sent. */
function useSystemStatus(client: ControlClient) {
  const [status, setStatus] = useState<SystemStatus | null | undefined>(undefined);
  const [fast, setFast] = useState(false);
  const busy = Boolean(status?.busy) || fast;
  useEffect(() => {
    let live = true;
    const poll = async () => {
      const next = await client.status();
      if (live) setStatus(next);
    };
    void poll();
    const timer = setInterval(() => void poll(), busy ? 1000 : 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [client, busy]);
  return { status, setFast };
}

/**
 * Settings > System: what ETHPS runs, its model and network, updates, Restart and Stop. Only the user's clicks reach the
 * control server. Model opens the More models card beside the chat (`onModels`), where models are picked. `onPay`
 * opens the page's Send dialog to an address (the zkAPI client's funding address), where it is checked and approved
 * like any payment; `myAddress` (the wallet connected in the page) is offered as a zkAPI withdrawal's destination.
 * With the zkapi model, its client gets its own zkAPI section after System (zkapi-client.tsx).
 */
export function SystemTab({
  client = defaultClient,
  onModels,
  onPay,
  myAddress,
}: {
  client?: ControlClient;
  onModels?: (() => void) | undefined;
  onPay?: ((to: string) => void) | undefined;
  myAddress?: string | null | undefined;
}) {
  const { status, setFast } = useSystemStatus(client);
  const [error, setError] = useState("");
  const [stopped, setStopped] = useState(false);
  const [uninstallOpened, setUninstallOpened] = useState(false);
  const [open, setOpen] = useState<"network" | null>(null);

  const act = async (action: ControlAction, body?: Record<string, unknown>) => {
    setError("");
    const reply = await client.send(action, body);
    if (!reply.ok) return setError(reply.message);
    if (action === "/stop") return setStopped(true);
    if (action === "/uninstall") return setUninstallOpened(true);
    // ETHPS now starts on the network chosen here: the page reloads on it, not on an earlier pick in the account menu.
    if (action === "/network") forgetNetworkKey(browserStorage());
    setFast(true);
    setTimeout(() => setFast(false), 5000);
  };
  const toggle = (which: "network") => setOpen(open === which ? null : which);

  return (
    <>
    <SettingGroup title="System" id="system-tab" icon="settings">
      {stopped ? (
        <SettingRow title="ETHPS is stopped." sub="You can close this tab. Start it again from the ETHPS icon, or with ./ethps start." />
      ) : status === undefined ? (
        <SettingRow title="Checking what ETHPS runs…" />
      ) : status === null ? (
        <div className="py-4">
          <Callout tone="caution" title="ETHPS is not answering." body="It may be restarting: this page reloads by itself when it is back. If it was stopped, start it again from the ETHPS icon or with ./ethps start." />
        </div>
      ) : (
        <>
          <Running status={status} error={error} onRestart={() => void act("/restart")} onStop={() => void act("/stop")} onCancel={() => void act("/cancel")} />
          {status.chat && onModels && (
            <SettingRow
              title="Model"
              sub={status.leftovers?.model ? `The local model ${status.leftovers.model} is still on this computer (about 5 GB) but not in use.` : undefined}
            >
              {status.leftovers?.model && <Button label="Remove it" size="sm" variant="ghost" disabled={Boolean(status.busy)} data-action="remove-model" onClick={() => void act("/remove-model")} />}
              <Button label="Choose a model" size="sm" data-action="open-models" onClick={onModels} />
            </SettingRow>
          )}
          {status.uses && <UsedWith status={status} onChange={(body) => void act("/uses", body)} />}
          <SettingRow title="Network" below={open === "network" && <NetworkForm status={status} onSwitch={(network) => void act("/network", { network })} />}>
            <Button label={status.network} aria-label={`Change the network, now ${status.network}`} aria-expanded={open === "network"} size="sm" onClick={() => toggle("network")} />
          </SettingRow>
          {status.tor && <TorRow tor={status.tor} busy={Boolean(status.busy)} client={client} onUse={(port) => void act("/tor/use", { port })} onOff={() => void act("/tor/off")} />}
          {status.browser?.available && <PrivateWindowRow browser={status.browser} client={client} />}
          <Updates status={status} onCheck={() => void act("/update/check")} onInstall={() => void act("/update/install")} />
          <Uninstall busy={Boolean(status.busy)} opened={uninstallOpened} onOpen={() => void act("/uninstall")} />
        </>
      )}
    </SettingGroup>
    {status?.zkapiClient && !stopped && (
      <ZkapiSection zk={status.zkapiClient} busy={Boolean(status.busy)} act={(action, body) => void act(action, body)} onPay={onPay} myAddress={myAddress} />
    )}
    </>
  );
}

/** Since when ETHPS runs, whether its services answer, what went wrong, and Restart / Stop. */
function Running({ status, error, onRestart, onStop, onCancel }: { status: SystemStatus; error: string; onRestart: () => void; onStop: () => void; onCancel: () => void }) {
  const [asking, setAsking] = useState(false);
  const busy = Boolean(status.busy);
  const since = new Date(status.startedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const down = status.services.filter((s) => !s.healthy);
  return (
    <SettingRow
      title={`Running ${status.mode === "background" ? "in the background" : "in a terminal"} since ${since}`}
      sub={down.length ? <span className="text-amber">{down.map((s) => s.name).join(", ")} not answering</span> : "Everything answers"}
      below={
        <>
          <Progress status={status} error={error} onCancel={onCancel} />
          {status.failure && <Callout tone="negative" title={`The ${status.failure.name} stopped.`} body={status.failure.text} alert actions={<Button label="Restart ETHPS" size="sm" disabled={busy} onClick={onRestart} />} />}
          {status.failure && status.failure.tail.length > 0 && (
            <Disclosure summary="Its last lines (kept in memory only, never saved)">
              <pre className="max-h-48 overflow-auto rounded-2xl bg-well p-3 text-[13px]/5 whitespace-pre-wrap">{status.failure.tail.join("\n")}</pre>
            </Disclosure>
          )}
          {status.zkapi?.problem && <Callout tone="caution" title="The zkAPI client is not usable." body={status.zkapi.problem} />}
          {asking && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14.5px]">Stop everything ETHPS started? This page stops working until you start it again.</span>
              <Button label="Yes, stop ETHPS" size="sm" variant="danger" data-action="system-stop-confirm" onClick={onStop} />
              <Button label="Cancel" size="sm" variant="ghost" onClick={() => setAsking(false)} />
            </div>
          )}
          <Disclosure summary="Services and events" open={down.length > 0}>
            <div className="grid gap-3">
              <Services status={status} />
              <Events events={status.events} />
            </div>
          </Disclosure>
        </>
      }
    >
      {!asking && (
        <>
          <Button label="Restart" size="sm" variant="caution" disabled={busy} onClick={onRestart} />
          <Button label="Stop" aria-label="Stop ETHPS" size="sm" variant="caution" disabled={busy} data-action="system-stop" onClick={() => setAsking(true)} />
        </>
      )}
    </SettingRow>
  );
}

function Services({ status }: { status: SystemStatus }) {
  return (
    <ul id="system-services" className="grid gap-1">
      {status.services.map((s) => (
        <li key={s.id} data-service={s.id} data-healthy={s.healthy} className="flex flex-wrap items-center gap-x-2 text-[14px]">
          <span aria-hidden="true" className={cx("size-2 rounded-full", s.healthy ? "bg-jade" : "bg-coral")} />
          <span className="font-medium">{s.name}</span>
          <span className="text-ink-3">port {s.port}</span>
          <span className="text-ink-2">{s.healthy ? "answering" : "not answering"}</span>
          {s.reused && <span className="text-ink-3">(started outside ETHPS; left alone)</span>}
        </li>
      ))}
    </ul>
  );
}

function Progress({ status, error, onCancel }: { status: SystemStatus; error: string; onCancel: () => void }) {
  if (error) return <p role="alert" className="text-[13.5px] text-coral">{error}</p>;
  const steps = status.steps ?? [];
  if (status.busy) {
    return (
      <div className="grid gap-2">
        <p role="status" className="text-[13.5px] text-ink-2">
          Working on it… A model download can take several minutes. The page may reload when the services restart.
        </p>
        {steps.length > 0 && <Steps steps={steps} />}
        {status.cancellable && (
          <div>
            <Button label="Cancel" size="sm" variant="ghost" data-action="system-cancel" onClick={onCancel} />
          </div>
        )}
      </div>
    );
  }
  if (!status.result) return null;
  return (
    <div className="grid gap-2">
      <p role="status" className={cx("text-[13.5px]", status.result.ok ? "text-jade" : "text-coral")}>
        {status.result.text}
      </p>
      {!status.result.ok && steps.some((s) => s.state === "failed" || s.state === "cancelled") && <Steps steps={steps} />}
    </div>
  );
}

const STEP_MARKS: Record<SwitchStep["state"], string> = { todo: "·", running: "…", done: "✓", manual: "!", failed: "✗", cancelled: "–" };

/** A switch's install steps (#327): the running one shows its latest output line, a failed one its fix. */
function Steps({ steps }: { steps: readonly SwitchStep[] }) {
  return (
    <ul id="system-steps" className="grid gap-1 text-[13.5px]">
      {steps.map((s) => (
        <li key={s.id} data-step={s.id} data-state={s.state} className="grid grid-cols-[18px_1fr] gap-x-2">
          <span aria-hidden="true" className={cx(s.state === "done" && "text-jade", s.state === "failed" && "text-coral", s.state === "running" && "text-amber")}>
            {STEP_MARKS[s.state]}
          </span>
          <span>{s.label}</span>
          {s.state === "running" && (s.text || s.line) && <span className="col-start-2 truncate font-mono text-[12.5px] text-ink-3">{s.text || s.line}</span>}
          {(s.state === "failed" || s.state === "manual") && s.text && <span className="col-start-2 text-[13px] text-coral">{s.text}</span>}
        </li>
      ))}
    </ul>
  );
}

const ASSISTANTS = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["desktop", "Claude Desktop"],
] as const;

/**
 * Which assistants reach the wallet (#327). Each switch sends the whole new list; ETHPS installs and registers
 * what is added, and unregisters what is taken out. The document reader can't be turned off (#512): only a
 * profile saved without it shows a switch, to turn it on.
 */
function UsedWith({ status, onChange }: { status: SystemStatus; onChange: (body: Record<string, unknown>) => void }) {
  const uses = status.uses ?? [];
  const busy = Boolean(status.busy);
  const toggle = (id: string) => onChange({ uses: uses.includes(id) ? uses.filter((u) => u !== id) : [...uses, id] });
  return (
    <SettingRow
      id="system-uses"
      title="Used with"
      sub="Turn an assistant on to let it read the wallet and prepare payments. Turning one off removes ETHPS from it."
      below={
        <ul className="grid gap-2">
          {ASSISTANTS.map(([id, name]) => (
            <li key={id} className="flex items-center justify-between gap-3 text-[14.5px]">
              <span>{name}</span>
              <Switch on={uses.includes(id)} label={`Use ETHPS with ${name}`} disabled={busy} data-use={id} onClick={() => toggle(id)} />
            </li>
          ))}
          {status.chat && !status.documents && (
            <li className="flex items-center justify-between gap-3 text-[14.5px]">
              <span>Check links and PDFs you share (document reader). Off: links and PDFs are not opened.</span>
              <Switch on={false} label="Check links and PDFs" disabled={busy} data-use="documents" onClick={() => onChange({ documents: true })} />
            </li>
          )}
        </ul>
      }
    />
  );
}

function NetworkForm({ status, onSwitch }: { status: SystemStatus; onSwitch: (network: string) => void }) {
  const [network, setNetwork] = useState(status.network);
  return (
    <form
      id="system-network-form"
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSwitch(network);
      }}
    >
      <Field id="system-network" label={`Network (now ${status.network})`} hint={<Hint>Switching restarts ETHPS and reloads this page. Switch your wallet to the same network. The local Anvil chain installs Foundry the first time.</Hint>}>
        <select id="system-network" className={FIELD_CLASS} value={network} onChange={(e) => setNetwork(e.target.value)}>
          {status.networks.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </Field>
      <div>
        <Button type="submit" label="Switch network" size="sm" variant="primary" disabled={Boolean(status.busy) || network === status.network} />
      </div>
    </form>
  );
}

function Updates({ status, onCheck, onInstall }: { status: SystemStatus; onCheck: () => void; onInstall: () => void }) {
  const { version, update } = status;
  const busy = Boolean(status.busy);
  const releases = update?.page && !update.canInstall && update.newer !== false;
  return (
    <SettingRow
      id="system-updates"
      data-version-kind={version.kind}
      title={`ETHPS ${version.current ?? "(a git clone)"}`}
      sub={
        version.kind === "clone"
          ? "A clone gets new versions with ./ethps update in a terminal (git pull)."
          : update && (
              <>
                {update.text}
                {releases && (
                  <>
                    {" "}
                    <a href={update.page} target="_blank" rel="noopener noreferrer" className="hover:underline">
                      Open the Releases page
                    </a>
                  </>
                )}
              </>
            )
      }
    >
      {version.kind !== "clone" &&
        (update?.canInstall ? (
          <Button label={`Install ${update.latest}`} size="sm" variant="primary" disabled={busy} data-action="system-update-install" onClick={onInstall} />
        ) : (
          <Button label="Check for updates" size="sm" variant="ghost" disabled={busy} data-action="system-update-check" onClick={onCheck} />
        ))}
    </SettingRow>
  );
}

function Events({ events }: { events: readonly string[] }) {
  if (!events.length) return null;
  return (
    <ul id="system-events" className="grid gap-0.5 text-[13px]/[18px] text-ink-3">
      {[...events].reverse().map((line, i) => (
        <li key={i} className="[overflow-wrap:anywhere]">
          {line}
        </li>
      ))}
    </ul>
  );
}

/**
 * Uninstall (#328): opens the uninstall page, the same one Uninstall ETHPS opens (#484), which asks about each part
 * of the data, each local model and each tool before it removes anything. ETHPS keeps running until the user confirms
 * there.
 */
function Uninstall({ busy, opened, onOpen }: { busy: boolean; opened: boolean; onOpen: () => void }) {
  return (
    <SettingRow
      id="system-uninstall"
      title="Uninstall ETHPS"
      sub="Removes the installed copy, the ETHPS icon, and ETHPS from Claude Code, Codex and Claude Desktop. It asks first what else to remove: your data, local models and the tools ETHPS installed."
      below={opened && <p className="text-[14px] text-ink-2">The uninstall opened in a new browser tab. Nothing is removed until you confirm there.</p>}
    >
      <Button label="Uninstall…" size="sm" variant="caution" disabled={busy} data-action="system-uninstall" onClick={onOpen} />
    </SettingRow>
  );
}

/** How to get Tor running on each OS (#329). Tor Browser is the easy way everywhere: it opens Tor on 9150 while it is open. */
function torSteps(platform: string): string[] {
  const browser = "Or install Tor Browser from torproject.org and keep it open while you use ETHPS.";
  if (platform === "linux") return ["Install Tor: on Ubuntu or Debian, run sudo apt install tor in a terminal (Fedora: sudo dnf install tor, then sudo systemctl start tor). It then runs by itself.", browser];
  if (platform === "darwin") return ["Install Tor Browser from torproject.org and keep it open while you use ETHPS.", "Or, with Homebrew: brew install tor, then brew services start tor."];
  return ["Install Tor Browser from torproject.org and keep it open while you use ETHPS."];
}

/**
 * Tor in three steps (#329): get it running, let ETHPS find it, switch to it. ETHPS then sends hosted-model
 * messages, wallet reads and link checks through it (LLM_PROXY_URL); a restart applies it.
 */
function TorRow({ tor, busy, client, onUse, onOff }: { tor: NonNullable<SystemStatus["tor"]>; busy: boolean; client: ControlClient; onUse: (port: number) => void; onOff: () => void }) {
  const [found, setFound] = useState<number[] | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    setFound((await client.findTor?.()) ?? null);
    setChecking(false);
  };
  if (tor.proxy) {
    return (
      <SettingRow id="system-tor" data-tor="on" title="Private connection (Tor): on" sub={`Hosted-model messages, wallet reads and link checks go through ${tor.proxy}. Local models never use it.`}>
        <Button label="Turn off" size="sm" variant="ghost" disabled={busy} data-action="tor-off" onClick={onOff} />
      </SettingRow>
    );
  }
  return (
    <SettingRow
      id="system-tor"
      data-tor="off"
      title="Private connection (Tor): off"
      sub="With Tor, the model company, the wallet's network node and link checks don't see your internet address. Your API key still tells the model company which account sent a message."
      below={
        <Disclosure summary="Set up Tor">
          <ol className="grid list-decimal gap-2 pl-5 text-[14px]">
            <li>
              {torSteps(tor.platform).map((t) => (
                <p key={t}>{t}</p>
              ))}
              <a href="https://www.torproject.org/download/" target="_blank" rel="noopener noreferrer" className="text-jade hover:underline">
                torproject.org/download ↗
              </a>
            </li>
            <li className="grid justify-items-start gap-1">
              <span>Let ETHPS look for it.</span>
              <Button label={checking ? "Looking…" : "Check for Tor"} size="sm" disabled={checking} data-action="tor-check" onClick={() => void check()} />
              {found === null && <span className="text-[13.5px] text-coral">ETHPS did not answer. Try again in a moment.</span>}
              {found?.length === 0 && <span className="text-[13.5px] text-coral">Tor is not running yet. Start it (or open Tor Browser), wait a few seconds, then check again.</span>}
              {found && found.length > 0 && <span className="text-[13.5px] text-jade">Found Tor{found.includes(9150) && !found.includes(9050) ? " (Tor Browser)" : ""}.</span>}
            </li>
            <li className="grid justify-items-start gap-1">
              <span>Switch ETHPS to it. ETHPS restarts, and this page reloads.</span>
              <Button label="Use Tor" size="sm" variant="primary" disabled={busy || !found?.length} data-action="tor-use" onClick={() => found?.length && onUse(found.includes(9050) ? 9050 : 9150)} />
            </li>
          </ol>
        </Disclosure>
      }
    />
  );
}
