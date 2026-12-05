import { useState } from "react";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Orb } from "@/components/ui/orb";
import { SettingRow } from "@/components/ui/setting-row";
import { UpgradeAccountDialog } from "@/features/automations/components/upgrade-account";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { canUpgradeToSmartAccount } from "@/features/wallet/lib/wallet";
import { NETWORK } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { useAutomations, useServices } from "@/providers/services-provider";

/** The connected account with Disconnect, and MetaMask's smart-account upgrade when it can be done. The top bar's account menu shows the same account. */
export function AccountRows({ onConnect }: { onConnect?: (() => void) | undefined }) {
  const { core, wallet, notice } = useServices();
  const automations = useAutomations();
  const state = useWalletInfo();
  const [error, setError] = useState("");
  const [upgrading, setUpgrading] = useState(false);

  if (state.status !== "ready" || !state.address) {
    return (
      <SettingRow title="No wallet connected" sub={state.status === "error" ? state.message : undefined}>
        {onConnect && <Button label="Connect" variant="primary" size="sm" disabled={!core.controller} onClick={onConnect} />}
      </SettingRow>
    );
  }

  const { info, address } = state;
  const disconnect = async () => {
    setError("");
    try {
      await wallet.disconnect(() => core.walletAdapter!.disconnect());
      notice("You disconnected your wallet. Connect again to see your balance or approve transfers.");
    } catch (e) {
      const err = toErrorInfo(e);
      setError(err.code === "UNSUPPORTED_METHOD" ? `Your wallet cannot be disconnected from this page. In ${wallet.browserWallet?.name ?? "your wallet"}, open its connected sites and disconnect this site.` : err.message);
    }
  };
  const warnings = info.warnings.filter((w) => typeof w === "string" && w.length > 0);
  const upgradable = automations.service && canUpgradeToSmartAccount(info, wallet.metaMask);
  const source = wallet.source === "phone" ? `Phone wallet${wallet.phoneName ? ` (${wallet.phoneName})` : ""}` : `${wallet.browserWallet?.name ?? "Wallet"} in this browser`;
  return (
    <>
      <SettingRow
        lead={<Orb address={address} />}
        title={<span title={address}>{shortAddress(address)}</span>}
        sub={
          <>
            {source}
            {info.metamaskSmartAccount && " smart account"} · {info.onExpectedNetwork ? NETWORK.name : <span className="text-amber">Wrong network</span>}
          </>
        }
        below={
          (warnings.length > 0 || error) && (
            <>
              {warnings.length > 0 && <Callout tone="caution" title="Wallet warning" items={warnings} alert />}
              {error && (
                <p className="text-[13.5px] text-coral" role="status">
                  {error}
                </p>
              )}
            </>
          )
        }
      >
        <Button label="Disconnect" variant="ghost" size="sm" onClick={() => void disconnect()} />
      </SettingRow>
      {upgradable && (
        <SettingRow title="Smart account" sub="Lets payments run on their own: on a date, on repeat, or to your contacts automatically.">
          <Button label="Upgrade" size="sm" data-action="settings-upgrade-account" onClick={() => setUpgrading(true)} />
          <UpgradeAccountDialog open={upgrading} onClose={() => setUpgrading(false)} />
        </SettingRow>
      )}
    </>
  );
}
