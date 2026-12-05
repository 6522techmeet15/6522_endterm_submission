import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { UPGRADE } from "@/features/automations/lib/automations";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { useAutomations } from "@/providers/services-provider";

const GAINS = ["Pay someone once on a date you pick", "Pay the same amount on repeat until an end date", "Let the assistant pay your contacts automatically, within a limit"];
const KEEPS = ["Your address, balance and history stay the same.", "MetaMask shows its own screen: nothing changes until you confirm there.", "It is one transaction, so it costs one network fee."];
const PROGRESS = {
  in_wallet: "Approve the upgrade on MetaMask's own screen.",
  confirming: "MetaMask sent the upgrade. Waiting for the network to confirm it.",
} as const;

/**
 * The upgrade to MetaMask's smart account, opened from the account menu or Settings. Its button opens MetaMask's own
 * screen at once (Automations.upgrade), as the button on a permission card does. Nothing changes until MetaMask confirms.
 */
export function UpgradeAccountDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const automations = useAutomations();
  const wallet = useWalletInfo();
  if (!automations.service) return null;
  const upgrading = automations.upgrading;
  const error = automations.errors.get(UPGRADE);
  const done = wallet.status === "ready" && wallet.info.metamaskSmartAccount === true;
  return (
      <Dialog open={open} onClose={onClose} title="Upgrade to a smart account" subtitle="MetaMask's own smart account, for payments that run on their own." size="md">
        <div className="grid gap-5 p-5">
          <div className="grid gap-2">
            <p className="text-[13px] font-medium text-ink-2">What it adds</p>
            <ul className="grid gap-1.5">
              {GAINS.map((g) => (
                <li key={g} className="flex items-start gap-2">
                  <Icon name="check" className="mt-0.5 size-4 shrink-0 text-jade" />
                  {g}
                </li>
              ))}
            </ul>
          </div>
          <ul className="grid gap-1 rounded-lg border border-hair bg-ground p-3 text-[13px] text-ink-2">
            {KEEPS.map((k) => (
              <li key={k}>{k}</li>
            ))}
          </ul>
          {done ? (
            <Callout tone="positive" title="Your account is now a MetaMask smart account." />
          ) : (
            <>
              <Button
                label={upgrading ? "Upgrading…" : "Upgrade in MetaMask"}
                variant="primary"
                className="justify-self-start"
                disabled={automations.locked || upgrading !== null}
                data-action="upgrade-account-start"
                onClick={() => void automations.upgrade()}
              />
              {upgrading && <p role="status" className="text-[13.5px] text-ink-3">{PROGRESS[upgrading]}</p>}
              {error && !upgrading && <Callout tone="caution" title={error} alert />}
            </>
          )}
        </div>
      </Dialog>
  );
}
