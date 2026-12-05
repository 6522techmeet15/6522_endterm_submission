import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/setting-row";
import { CONTROL_TOKEN, createControlClient, type BrowserWindow, type ControlClient } from "@/features/system/lib/control";
import { cx } from "@/lib/utils";

const defaultClient = createControlClient();

type Mode = "tor" | "setup";
type Step = BrowserWindow["step"];

/**
 * Opens the private window or the MetaMask setup window through the control server, then follows its steps
 * ("close this window…") until it is done. Without a control server (a page not started by ethps start): null.
 */
function useOpenWindow(client: ControlClient) {
  const [step, setStep] = useState<Step>(null);
  const waiting = Boolean(step?.waiting);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      void client.status().then((s) => s?.browser && setStep(s.browser.step));
    }, 1500);
    return () => clearInterval(timer);
  }, [client, waiting]);
  const open = async (mode: Mode) => {
    const reply = await client.send("/browser", { mode });
    setStep(reply.ok ? { waiting: true, ok: true, text: "Opening…" } : { waiting: false, ok: false, text: reply.message });
  };
  return { step, open };
}

function StepText({ step }: { step: Step }) {
  if (!step) return null;
  return (
    <p role="status" data-browser-step={step.waiting ? "waiting" : step.ok ? "done" : "failed"} className={cx("text-[13.5px]", step.waiting ? "text-ink-2" : step.ok ? "text-jade" : "text-coral")}>
      {step.text}
    </p>
  );
}

/** One button for the page's notes: "Open the private window" in the normal browser, "Set up MetaMask" in the private window. */
export function OpenWindowButton({ mode, client = defaultClient }: { mode: Mode; client?: ControlClient }) {
  const { step, open } = useOpenWindow(client);
  if (!CONTROL_TOKEN && client === defaultClient) return null;
  return (
    <span className="grid justify-items-start gap-1">
      <Button label={mode === "setup" ? "Set up MetaMask" : "Open the private window"} size="sm" variant={mode === "setup" ? "primary" : "ghost"} data-action={`browser-${mode}`} disabled={Boolean(step?.waiting)} onClick={() => void open(mode)} />
      <StepText step={step} />
    </span>
  );
}

/** Settings > System: the private window and the one-time MetaMask setup, shown when a proxy (Tor) is set up. */
export function PrivateWindowRow({ browser, client = defaultClient }: { browser: BrowserWindow; client?: ControlClient }) {
  const { step, open } = useOpenWindow(client);
  const shown = step ?? browser.step;
  const busy = Boolean(shown?.waiting);
  const now = browser.open === "setup" ? "The setup window is open." : browser.open === "tor" ? "The private window is open." : "";
  return (
    <SettingRow
      id="system-private-window"
      data-window={browser.open ?? "closed"}
      title="Private browser window"
      sub={`A separate browser window where everything, MetaMask included, goes through Tor. ${now}`.trim()}
      below={
        <>
          <p className="text-[13.5px] text-ink-2">
            First time: Set up MetaMask opens the same window at MetaMask's page to install it and sign in. Google and Apple refuse sign-in over Tor, so only their sign-in pages are reached
            directly there (they see your internet address); MetaMask, its node and everything else still go through Tor. Close it when done, and ETHPS opens again in the private window.
          </p>
          <StepText step={shown} />
        </>
      }
    >
      <Button label="Set up MetaMask" size="sm" variant="ghost" disabled={busy} data-action="browser-setup" onClick={() => void open("setup")} />
      <Button label="Open the private window" size="sm" variant="primary" disabled={busy} data-action="browser-tor" onClick={() => void open("tor")} />
    </SettingRow>
  );
}
