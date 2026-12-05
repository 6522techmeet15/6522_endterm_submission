import { useEffect, useState } from "react";
import { formatEther } from "ethers";
import type { AccessController } from "#packages/core/controller/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { knownWalletName } from "#packages/adapters/wallets/browser/eip6963.js";
import { detectWalletSupport, type WalletSupport } from "#packages/adapters/wallets/browser/wallet-support.js";
import type { NetworkConfig } from "#packages/shared/config/networks.js";
import { browserStorage, NETWORK, saveNetworkKey } from "@/lib/config";
import { moveToNetwork } from "@/features/wallet/lib/wallet";
import { createChanges } from "@/lib/utils";
import type { Services } from "@/providers/services";
import { useChanges, useOptionalServices, useServices } from "@/providers/services-provider";

const NO_CHANGES = createChanges();

export type WalletInfo = Awaited<ReturnType<AccessController["getWalletInfo"]>>;
export type WalletState =
  | { status: "loading" }
  | { status: "ready"; info: WalletInfo; address: string | null; balanceEth: string | null }
  | { status: "error"; message: string };

/**
 * What buttons call the connected wallet: its own name (shown as text only), "your phone wallet", or
 * "your wallet" when none is chosen. MetaMask stays "MetaMask", so its labels read as before.
 */
export function useWalletName(): string {
  const wallet = useOptionalServices()?.wallet;
  useChanges(wallet?.changes ?? NO_CHANGES);
  if (!wallet) return "MetaMask";
  return wallet.source === "phone" ? "your phone wallet" : (wallet.browserWallet?.name ?? "your wallet");
}

/** What the chosen wallet can do here (wallet-support.ts), for `account`. Never asks the user anything. */
export function walletSupport(wallet: Services["wallet"], account: string | null): Promise<WalletSupport> {
  const browser = wallet.browserWallet;
  return detectWalletSupport(wallet.provider, {
    account,
    appChainId: NETWORK.chainId,
    appChainName: NETWORK.name,
    metaMask: wallet.metaMask,
    known: browser ? knownWalletName(browser) !== null : false,
    approvedMethods: wallet.approvedMethods,
  });
}

/** walletSupport, read again when the wallet, its account or its chain changes; null until first read. */
export function useWalletSupport(account: string | null, chainId: number | null): WalletSupport | null {
  const { wallet } = useServices();
  const version = useChanges(wallet.changes);
  const [support, setSupport] = useState<WalletSupport | null>(null);
  useEffect(() => {
    let live = true;
    void walletSupport(wallet, account).then((s) => live && setSupport(s));
    return () => {
      live = false;
    };
  }, [wallet, version, account, chainId]);
  return support;
}

// The last state read, so a screen that mounts again (Home after New chat) starts from it instead of "loading".
let last: WalletState = { status: "loading" };

/** How long one read is reused. A wallet or proposal change makes a new key, so it is read again at once. */
const WALLET_READ_TTL_MS = 3_000;

// The read in flight or just finished. Every mounted useWalletInfo shares it, so the screens open at once
// make one balance request instead of one each (each is a Tor round trip to the node; #300).
// `at` is when the read finished (null while it runs): a slow read over Tor is never read twice.
let shared: { core: Services["core"]; key: string; at: number | null; promise: Promise<WalletState> } | null = null;

function readWallet(core: Services["core"], controller: AccessController, key: string): Promise<WalletState> {
  if (shared && shared.core === core && shared.key === key && (shared.at === null || Date.now() - shared.at < WALLET_READ_TTL_MS)) {
    return shared.promise;
  }
  const promise = (async (): Promise<WalletState> => {
    const info = await controller.getWalletInfo();
    const address = info.connected && info.address ? info.address : null;
    const balanceEth = address && info.onExpectedNetwork ? formatEther(await core.walletAdapter!.getBalance(address)) : null;
    return { status: "ready", info, address, balanceEth };
  })();
  const entry: { core: Services["core"]; key: string; at: number | null; promise: Promise<WalletState> } = { core, key, at: null, promise };
  shared = entry;
  promise.then(
    () => {
      entry.at = Date.now();
    },
    // A failed read is never reused: the next mount tries again.
    () => {
      if (shared === entry) shared = null;
    },
  );
  return promise;
}

/** The connected account, its network and balance; read again whenever the wallet or a proposal changes. */
export function useWalletInfo(): WalletState {
  const { core, wallet } = useServices();
  const coreVersion = useChanges(core.changes);
  const walletVersion = useChanges(wallet.changes);
  const [state, setState] = useState<WalletState>(last);

  useEffect(() => {
    const controller = core.controller;
    if (!controller) return;
    let live = true;
    readWallet(core, controller, `${coreVersion}:${walletVersion}`).then(
      (next) => {
        if (live) setState((last = next));
      },
      (error) => {
        if (live) setState({ status: "error", message: toErrorInfo(error).message });
      },
    );
    return () => {
      live = false;
    };
  }, [core, coreVersion, walletVersion]);

  return core.error ? { status: "error", message: core.error } : state;
}

export const NETWORK_NOT_SAVED = "This browser did not let ETHPS save the network, so it stays on the current one. Allow this site to store data, then try again.";

/**
 * Moves the page to another network (moveToNetwork): `switchWallet` false when the wallet is already on it. Says so
 * in a notice when the browser blocks saving the pick.
 */
export function useNetworkMove(): (network: NetworkConfig, switchWallet: boolean) => Promise<void> {
  const services = useServices();
  const { core, sessions, notice } = services;
  return async (network, switchWallet) => {
    const adapter = core.walletAdapter;
    const moved = await moveToNetwork(network.key, {
      save: (key) => saveNetworkKey(browserStorage(), key),
      switchWallet:
        switchWallet && adapter && (await adapter.getAccount().catch(() => null))
          ? () => adapter.switchChain(network.chainId, { chainName: network.name, rpcUrl: network.rpcUrl, currencySymbol: network.currencySymbol })
          : null,
      newChat: () => sessions.store.setCurrent(null),
      reload: () => services.reload(),
    });
    if (!moved) notice(NETWORK_NOT_SAVED, "error");
  };
}
