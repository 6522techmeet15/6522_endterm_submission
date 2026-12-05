import { AccessLayerError } from "../../../shared/errors/errors.js";
import { Eip1193Wallet, type Eip1193Provider } from "../browser/eip1193-wallet.js";

interface InjectedProvider extends Eip1193Provider {
  readonly isMetaMask?: boolean;
  readonly providers?: readonly InjectedProvider[];
}

/**
 * Finds the injected MetaMask provider in the browser. Keys stay inside the extension;
 * this code only talks to it through EIP-1193 requests.
 */
export function findMetaMaskProvider(win: { ethereum?: unknown } = globalThis as { ethereum?: unknown }): Eip1193Provider {
  const injected = win.ethereum as InjectedProvider | undefined;
  if (!injected || typeof injected.request !== "function") {
    throw new AccessLayerError("NO_PROVIDER", "MetaMask was not found in this browser. Install or enable the MetaMask extension, then reload this page.");
  }
  // Several extensions may share window.ethereum; prefer the MetaMask one when listed.
  const candidate = injected.providers?.find((p) => p.isMetaMask) ?? injected;
  if (!candidate.isMetaMask) {
    throw new AccessLayerError("NO_PROVIDER", "The wallet extension in this browser is not MetaMask. Turn off other wallet extensions, enable MetaMask, then reload this page.");
  }
  return candidate;
}

export function createMetaMaskWallet(win?: { ethereum?: unknown }): Eip1193Wallet {
  return new Eip1193Wallet(findMetaMaskProvider(win), {
    id: "metamask",
    notes: ["MetaMask may let the user edit fee fields and nonce in its confirmation screen."],
  });
}
