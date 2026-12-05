import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Segmented } from "@/components/ui/segmented";
import { OnceForm, RepeatForm } from "@/features/automations/components/setup-forms";
import { Callout } from "@/components/ui/callout";
import { useWalletName } from "@/features/wallet/hooks/use-wallet-info";
import { useAutomations, useChanges, useServices } from "@/providers/services-provider";
import { DirectView } from "./direct";

type When = "now" | "once" | "repeat";
const WHEN = [
  ["now", "Now"],
  ["once", "On a date"],
  ["repeat", "Repeat"],
] as const;

/**
 * Send: now (checked, then approved in the approval window), or later as a MetaMask permission (once on a
 * date, or on repeat). The three forms stay mounted, so switching keeps what was typed.
 */
export function SendSheet({ open, to, onClose }: { open: boolean; to?: string | undefined; onClose: () => void }) {
  const automations = useAutomations();
  const { wallet } = useServices();
  useChanges(wallet.changes);
  const walletName = useWalletName();
  const [when, setWhen] = useState<When>("now");
  // Paying later is a MetaMask permission: another wallet is told so instead of getting a form that would fail.
  const needsMetaMask = (
    <Callout
      tone="caution"
      title="Needs MetaMask in this browser"
      body={`Paying on a date or on repeat is a MetaMask permission, so ${walletName} cannot set it up. Send it now instead, or connect MetaMask with Change wallet in your account menu.`}
    />
  );
  // Paying later needs MetaMask's permissions (not in MCP mode, not before the wallet is ready).
  const later = !!automations.service;
  return (
    <Dialog id="send-sheet" open={open} onClose={onClose} title="Send" size="md">
      {open && (
        <div className="grid gap-5 px-[26px] pt-4 pb-[26px]">
          {later && <Segmented label="When" options={WHEN} value={when} onChange={setWhen} />}
          <div hidden={when !== "now"}>
            <DirectView key={to ?? ""} mode="send" to={to} onProposed={onClose} />
          </div>
          {later && (
            <>
              <div hidden={when !== "once"} id="setup-once">
                {wallet.metaMaskFeatures ? <OnceForm /> : needsMetaMask}
              </div>
              <div hidden={when !== "repeat"} id="setup-repeat">
                {wallet.metaMaskFeatures ? <RepeatForm /> : needsMetaMask}
              </div>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
