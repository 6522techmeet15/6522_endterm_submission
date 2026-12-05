import { useEffect, useRef, useState, type ReactNode } from "react";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Badge } from "@/components/ui/badge";
import { Button, CopyButton } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Orb } from "@/components/ui/orb";
import { KeyValues } from "@/components/ui/key-values";
import { chainName, NETWORK, OFFERED_NETWORKS } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { canUpgradeToSmartAccount, pairingQrDataUrl } from "@/features/wallet/lib/wallet";
import { useNetworkMove, useWalletInfo, useWalletSupport, walletSupport, type WalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import type { WalletSupport } from "#packages/adapters/wallets/browser/wallet-support.js";
import { useChanges, useServices } from "@/providers/services-provider";
import { cx } from "@/lib/utils";

const ACCOUNT_TYPES = { eoa: "Standard account", contract: "Smart contract", eip7702_delegated: "EIP-7702 delegated account" } as const;


function NetworkBadge({ info }: { info: WalletInfo }) {
  if (info.onExpectedNetwork) return <Badge tone="positive">{NETWORK.name}</Badge>;
  return info.connected ? <Badge tone="caution">Wrong network</Badge> : <Badge>{NETWORK.name}</Badge>;
}

/** Top right: "Connect wallet", or the account with a dropdown of its details (and, with `onUpgrade`, the smart-account upgrade). */
export function WalletMenu({ onConnect, onUpgrade }: { onConnect: () => void; onUpgrade?: () => void }) {
  const { core } = useServices();
  const state = useWalletInfo();
  if (state.status === "ready" && state.address) {
    return (
      <>
        <AccountMenu address={state.address} info={state.info} balanceEth={state.balanceEth} onConnect={onConnect} {...(onUpgrade ? { onUpgrade } : {})} />
      </>
    );
  }
  return <Button id="connect-wallet" label="Connect wallet" variant="primary" size="sm" aria-haspopup="dialog" disabled={!core.controller} onClick={onConnect} />;
}

function AccountMenu({ address, info, balanceEth, onConnect, onUpgrade }: { address: string; info: WalletInfo; balanceEth: string | null; onConnect: () => void; onUpgrade?: () => void }) {
  const { core, wallet, notice } = useServices();
  const support = useWalletSupport(address, info.chainId ?? null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => ref.current?.contains(e.target as Node) || setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const disconnect = async () => {
    setError("");
    try {
      await wallet.disconnect(() => core.walletAdapter!.disconnect());
      notice("You disconnected your wallet. Connect again to see your balance or approve transfers.");
    } catch (e) {
      const info = toErrorInfo(e);
      setError(info.code === "UNSUPPORTED_METHOD" ? `Your wallet cannot be disconnected from this page. In ${wallet.browserWallet?.name ?? "your wallet"}, open its connected sites and disconnect this site.` : info.message);
    }
  };

  const accountType = info.metamaskSmartAccount ? "MetaMask smart account" : info.accountType ? ACCOUNT_TYPES[info.accountType] : "Account type unknown";
  const warnings = info.warnings.filter((w) => typeof w === "string" && w.length > 0);
  const upgradable = onUpgrade && canUpgradeToSmartAccount(info, wallet.metaMask);
  return (
    <div ref={ref} className="relative">
      <button
        id="account-pill"
        type="button"
        aria-expanded={open}
        aria-controls="wallet-status"
        onClick={() => setOpen(!open)}
        className="ml-1 inline-flex h-10 items-center gap-2.5 rounded-full bg-well pr-3.5 pl-[5px] whitespace-nowrap text-[14px] font-medium hover:bg-hair"
      >
        <Orb address={address} size="xs" />
        <span title={address} className="max-lg:hidden">{shortAddress(address)}</span>
        <span className={cx("size-[7px] rounded-full", info.onExpectedNetwork ? "bg-jade shadow-[0_0_0_3px_var(--color-jade-soft)]" : "bg-amber shadow-[0_0_0_3px_var(--color-amber-soft)]")} />
        <span className={cx("max-lg:hidden", info.onExpectedNetwork ? "text-ink-3" : "text-amber")}>{info.onExpectedNetwork ? NETWORK.name : "Wrong network"}</span>
        {info.metamaskSmartAccount && (
          <span title="MetaMask smart account" className="text-jade">
            <Icon name="shield" className="size-4" />
            <span className="sr-only">Smart account</span>
          </span>
        )}
      </button>
      {open && (
        <div id="wallet-status" className="animate-rise absolute top-12 right-0 z-30 grid w-[340px] gap-4 rounded-[24px] bg-sheet p-5 shadow-float">
          <div className="flex min-w-0 items-center gap-3">
            <Orb address={address} />
            <div className="min-w-0">
              <p className="flex items-center gap-1 font-medium">
                <span title={address}>{shortAddress(address)}</span>
                <CopyButton value={address} label="Copy address" iconOnly />
              </p>
              <p className="flex flex-wrap items-center gap-x-2 text-[13.5px] text-ink-3">
                {accountType}
                {upgradable && (
                  <button
                    type="button"
                    data-action="upgrade-account"
                    className="text-jade hover:underline"
                    onClick={() => {
                      setOpen(false);
                      onUpgrade();
                    }}
                  >
                    Upgrade to smart account
                  </button>
                )}
              </p>
            </div>
          </div>
          <div className="grid gap-1 rounded-2xl bg-well px-4 py-3.5">
            <p className="text-[13.5px] text-ink-3">Balance</p>
            {balanceEth === null ? (
              <p className="text-ink-3">Switch to {NETWORK.name} to see it</p>
            ) : (
              <p className="font-display text-[28px]/8 font-semibold tracking-[-0.02em] [overflow-wrap:anywhere]">
                {Number(balanceEth).toLocaleString("en-US", { maximumFractionDigits: 6 })}
                <span className="ml-1.5 text-[15px] font-medium whitespace-nowrap text-ink-2">ETH</span>
              </p>
            )}
          </div>
          <KeyValues
            rows={[
              { label: "Network", value: <NetworkBadge info={info} /> },
              { label: "Chain", value: String(info.chainId ?? ""), mono: true },
              { label: "Wallet", value: wallet.source === "phone" ? `Phone wallet${wallet.phoneName ? ` (${wallet.phoneName})` : ""}` : `${wallet.browserWallet?.name ?? "Wallet"} in this browser` },
            ]}
          />
          <NetworkPicker />
          {warnings.length > 0 && <Callout tone="caution" title="Wallet warning" items={warnings} alert />}
          <SupportList support={support} />
          <div className="grid gap-2">
            <Button
              label="Change wallet"
              variant="ghost"
              size="sm"
              data-action="change-wallet"
              onClick={() => {
                setOpen(false);
                onConnect();
              }}
            />
            <Button label="Disconnect" variant="ghost" size="sm" data-action="disconnect" onClick={() => void disconnect()} />
            {error && (
              <p className="text-[13.5px] text-coral" role="status">
                {error}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The networks this page may run on; picking one saves it and reloads the page on it (useNetworkMove). Not in MCP
 * mode, where the MCP server runs on ethps.toml's network.
 */
function NetworkPicker() {
  const { mcp, wallet } = useServices();
  const move = useNetworkMove();
  if (mcp || OFFERED_NETWORKS.length < 2) return null;
  return (
    <div id="network-picker" className="grid gap-1.5">
      <p className="text-xs text-ink-2">Use ETHPS on</p>
      <div className="flex flex-wrap gap-1.5">
        {OFFERED_NETWORKS.map((n) => {
          const current = n.key === NETWORK.key;
          return (
            <button
              key={n.key}
              type="button"
              data-network={n.key}
              aria-pressed={current}
              disabled={current || wallet.requestOpen}
              onClick={() => void move(n, true)}
              className={cx("rounded-full px-3 py-1.5 text-[13.5px] font-medium", current ? "bg-ink text-sheet" : "bg-well text-ink-2 enabled:hover:bg-hair disabled:opacity-50")}
            >
              {n.name}
            </button>
          );
        })}
      </div>
      {wallet.requestOpen && <p className="text-xs text-ink-3">Finish the request open in your wallet first: switching networks reloads the page.</p>}
    </div>
  );
}

const SUPPORT_MARK = { yes: ["check", "text-jade", "Yes"], no: ["x", "text-coral", "No"], unknown: ["info", "text-ink-3", "Not known yet"] } as const;

/** What the wallet can do here: each feature with yes, no or not known, and what to do instead. */
function SupportList({ support }: { support: WalletSupport | null }) {
  if (!support) return <p className="text-xs text-ink-3">Checking what this wallet can do…</p>;
  return (
    <div id="wallet-support" className="grid gap-1.5">
      <p className="text-xs text-ink-2">What it can do here</p>
      <ul className="grid gap-1.5">
        {support.items.map((i) => {
          const [icon, tone, word] = SUPPORT_MARK[i.support];
          return (
            <li key={i.feature} data-feature={i.feature} data-support={i.support} className="flex gap-2 text-xs">
              <span className={tone}>
                <Icon name={icon} className="size-3.5" />
                <span className="sr-only">{word}</span>
              </span>
              <span>
                <span className="text-ink">{i.label}</span>
                {i.support !== "yes" && <span className="block text-ink-3">{i.note}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** One line for the notice after connecting: what this wallet cannot do here, and what to do. */
export function unsupportedSummary(name: string, support: WalletSupport): string | null {
  const no = support.items.filter((i) => i.support === "no");
  if (no.length === 0) return null;
  return `Not available with ${name}: ${no.map((i) => i.label.toLowerCase()).join("; ")}. Open your account at the top right to see why and what to use instead, or choose another wallet there.`;
}

/** Choose one of the wallets in this browser (EIP-6963), or a phone wallet by QR code. */
export function ConnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { core, wallet, notice } = useServices();
  useChanges(wallet.changes); // a wallet extension that loads late appears in the list
  const [view, setView] = useState<"choices" | "pairing">("choices");
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState("");

  // At selection time: what the chosen wallet cannot do here, said once, with where to see more.
  const tellSupport = async () => {
    const account = await core.walletAdapter?.getAccount().catch(() => null);
    const summary = unsupportedSummary(wallet.source === "phone" ? "your phone wallet" : (wallet.browserWallet?.name ?? "this wallet"), await walletSupport(wallet, account ?? null));
    if (summary) notice(summary, "warning");
  };
  const back = () => {
    wallet.stopPairing();
    setView("choices");
    setUri(null);
  };
  const close = () => {
    back();
    setError("");
    onClose();
  };
  const connectBrowser = async (id: string) => {
    setError("");
    try {
      await wallet.connectBrowser(id, () => core.walletAdapter!.connect());
      close();
      void tellSupport();
    } catch (e) {
      setError(toErrorInfo(e).message);
    }
  };
  const connectPhone = async () => {
    setError("");
    setView("pairing");
    try {
      if (!(await wallet.connectPhone(setUri))) return;
      close();
      notice("Connected your phone wallet. Transactions you approve here are confirmed on your phone.");
      void tellSupport();
    } catch (e) {
      back();
      setError(toErrorInfo(e).message);
    }
  };

  const qr = uri ? pairingQrDataUrl(uri) : null;
  return (
    <Dialog id="connect-dialog" open={open} onClose={close} title="Connect a wallet">
      <section className="grid gap-1 px-[26px] pt-3 pb-[26px]">
        {view === "choices" ? (
          <>
            {wallet.switchBlocked && <Callout tone="caution" title="Finish the open request first" body={wallet.switchBlocked} />}
            {/* #329: ETHPS is a test project; a wallet holding real money should never be the one connected. */}
            <Callout
              tone="caution"
              title="Use a separate test wallet"
              body={`Connect a wallet (or an account in it) made only for testing, with no real money in it. ${NETWORK.isLocal ? "On the local chain, ETHPS can give it fake ETH." : NETWORK.chainId === 11155111 ? "Sepolia test ETH is free from a faucet." : `${NETWORK.name} uses real money: switch to a test network unless you know what you are doing.`}`}
            />
            {wallet.browserAvailable ? (
              wallet.browserWallets.map((w) => (
                <Option
                  key={w.id}
                  title={w.name}
                  icon={w.icon}
                  text="In this browser. Confirm each transaction in the extension."
                  action={
                    <Button
                      label={`Use ${w.name}`}
                      variant="primary"
                      disabled={wallet.switchBlocked !== null && wallet.browserWallet?.id !== w.id}
                      data-action="connect-browser"
                      data-wallet={w.id}
                      onClick={() => void connectBrowser(w.id)}
                    />
                  }
                />
              ))
            ) : (
              <Option
                title="Browser wallet"
                text="No wallet extension was found in this browser. Install or enable one (MetaMask, Rabby, Coinbase Wallet…), then reload this page."
                action={<Button label="Use browser wallet" variant="primary" disabled data-action="connect-browser" />}
              />
            )}
            <Option
              title="Phone wallet"
              text={
                wallet.phoneConfigured
                  ? `Scan a QR code with your wallet app (MetaMask Mobile, Rainbow, Trust or another WalletConnect wallet), set to ${NETWORK.name}. Confirm each transaction on your phone.`
                  : "Phone wallets are not set up: set wallet.walletconnect_project_id in ethps.local.toml, then restart the page server."
              }
              action={<Button label="Show QR code" disabled={!wallet.phoneConfigured || (wallet.switchBlocked !== null && wallet.source !== "phone")} data-action="connect-phone" onClick={() => void connectPhone()} />}
            />
            <p id="connect-message" role="status" className="min-h-5 text-[13.5px] text-coral">
              {error}
            </p>
          </>
        ) : (
          <div className="grid justify-items-center gap-2.5 text-center">
            {qr && uri ? (
              <>
                <img src={qr} alt="QR code to connect a phone wallet" className="rounded-[20px] bg-white p-2 [image-rendering:pixelated]" />
                <p className="text-[14.5px] text-ink-2">Open your wallet app on your phone, choose Scan or WalletConnect, and scan this code. Then approve the connection on your phone.</p>
                <p className="text-[14px] text-ink-3">
                  On this phone already? <CopyButton value={uri} label="Copy connection link" size="sm" />
                </p>
              </>
            ) : (
              <p className="text-ink-3">Preparing a QR code…</p>
            )}
            <Button label="Back" variant="ghost" size="sm" data-action="connect-back" onClick={back} />
          </div>
        )}
      </section>
    </Dialog>
  );
}

/** `title` and `icon` may come from a wallet extension: text and an image data URL only. */
function Option({ title, text, action, icon }: { title: string; text: string; action: ReactNode; icon?: string | null }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-hair py-4 last-of-type:border-0">
      {icon && <img src={icon} alt="" className="size-8 shrink-0 rounded-md" />}
      <div className="grid min-w-0 flex-1 gap-0.5">
        <p className="font-semibold [overflow-wrap:anywhere]">{title}</p>
        <p className="text-[14px] text-ink-3">{text}</p>
      </div>
      {action}
    </div>
  );
}

/**
 * On every page while the wallet is on another network, with a button to switch it. When that network is one the
 * page offers, also a button to use it in ETHPS instead (not in MCP mode, which stays on ethps.toml's network).
 */
export function NetworkAlert() {
  const { core, wallet, notice, mcp } = useServices();
  const state = useWalletInfo();
  const move = useNetworkMove();
  if (state.status !== "ready" || !state.info.connected || state.info.onExpectedNetwork) return null;
  const walletChain = state.info.chainId;
  const follow = mcp ? undefined : OFFERED_NETWORKS.find((n) => n.chainId === walletChain);
  const switchNetwork = async () => {
    try {
      await core.walletAdapter!.switchChain(NETWORK.chainId, { chainName: NETWORK.name, rpcUrl: NETWORK.rpcUrl, currencySymbol: NETWORK.currencySymbol });
      wallet.changes.notify();
    } catch (e) {
      notice(toErrorInfo(e).message, "error");
    }
  };
  return (
    <div id="network-alert">
      <Callout
        tone="caution"
        alert
        title="Your wallet is on a different network"
        body={`Your wallet is on ${walletChain === null ? "an unknown network" : chainName(walletChain)}, but ETHPS is set to ${NETWORK.name} (chain ${NETWORK.chainId}). Switch networks to see your balance and send transfers.`}
        actions={
          <>
            <Button id="switch-network" label="Switch network in your wallet" variant="caution" size="sm" onClick={() => void switchNetwork()} />
            {follow && <Button id="use-wallet-network" label={`Use ${follow.name} in ETHPS`} variant="ghost" size="sm" disabled={wallet.requestOpen} onClick={() => void move(follow, false)} />}
          </>
        }
      />
    </div>
  );
}
