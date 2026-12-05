import { useEffect, useMemo } from "react";
import type { Address } from "#packages/core/wallet/index.js";
import type { Eip1193Like } from "#packages/adapters/wallets/metamask/advanced-permissions.js";
import { PermissionsModel } from "@/features/transfers/lib/permissions";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { createChanges } from "@/lib/utils";
import { useAutomations, useChanges, useServices } from "@/providers/services-provider";

const NO_MODEL = createChanges();

/**
 * The session key and the automatic-payment permissions of the connected MetaMask account. Null in
 * MCP mode (no automatic payments there) and with a phone wallet (it cannot grant permissions).
 */
export function usePermissions(): PermissionsModel | null {
  const { wallet, storage, automation } = useServices();
  const schedules = useAutomations().schedules.list;
  useChanges(wallet.changes);
  const info = useWalletInfo();
  const account = info.status === "ready" && info.info.onExpectedNetwork ? info.address : null;
  const model = useMemo(
    () =>
      automation
        ? new PermissionsModel({ provider: wallet.provider as unknown as Eip1193Like, redeemer: automation.redeemer, keys: automation.keys, framework: automation.framework, storage })
        : null,
    [wallet, automation, storage],
  );
  useChanges(model?.changes ?? NO_MODEL);
  useEffect(() => void model?.load(account as Address | null), [model, account]);
  // Listing the schedules makes the key when there is none yet.
  useEffect(() => void (schedules && model?.reloadKey()), [model, schedules]);
  return model && wallet.metaMaskFeatures ? model : null;
}
