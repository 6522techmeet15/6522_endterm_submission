import { useState } from "react";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { NETWORK } from "@/lib/config";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { useServices } from "@/providers/services-provider";

/** Below this, a test account is treated as empty: enough for a few test payments and their fees. */
export const LOW_TEST_BALANCE_ETH = 0.01;
/** What "Fund my wallet" gives an account on the local chain. */
const ANVIL_FUNDS_WEI = 100n * 10n ** 18n;

/**
 * Gives the account test ETH on the local chain (#329): `anvil_setBalance` on Anvil itself, which only a
 * node on this computer answers (the page's CSP lets it reach no other node directly). No key to import.
 * Then `evm_mine`: anvil_setBalance changes the state without a block, so the latest block's state root no
 * longer matches its state (its balance proofs fail) and a wallet that keeps answers per block number
 * (MetaMask) still shows the old balance. A new block holds the new balance.
 */
export async function fundOnAnvil(rpcUrl: string, address: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const send = async (id: number, method: string, params: readonly unknown[]) => {
    const r = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const json = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!r.ok || json.error) throw new Error(`The local chain did not add the test ETH (${json.error?.message ?? `HTTP ${r.status}`}). Check that ETHPS is running, then click again.`);
  };
  await send(1, "anvil_setBalance", [address, `0x${ANVIL_FUNDS_WEI.toString(16)}`]);
  await send(2, "evm_mine", []);
}

/**
 * On every page while the connected account has (almost) no test ETH on the local chain (#329): a button that funds
 * it. Never on another network: Sepolia's faucets are outside the app, and elsewhere the money is real.
 */
export function FundAlert({ fetchImpl = fetch }: { fetchImpl?: typeof fetch }) {
  const { wallet, notice } = useServices();
  const state = useWalletInfo();
  const [busy, setBusy] = useState(false);
  if (!NETWORK.isLocal || state.status !== "ready" || !state.address || state.balanceEth === null) return null;
  if (Number(state.balanceEth) >= LOW_TEST_BALANCE_ETH) return null;
  const address = state.address;
  const fund = async () => {
    setBusy(true);
    try {
      await fundOnAnvil(NETWORK.rpcUrl, address, fetchImpl);
      wallet.changes.notify();
      notice("Added 100 test ETH to your account on the local chain.", "info");
    } catch (e) {
      notice(toErrorInfo(e).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div id="fund-alert">
      <Callout
        tone="accent"
        title="Your account has no test ETH yet"
        body="On the local chain, ETHPS can add fake ETH to it. Nothing here is real money."
        actions={<Button id="fund-wallet" label="Fund my wallet" variant="primary" size="sm" disabled={busy} onClick={() => void fund()} />}
      />
    </div>
  );
}
