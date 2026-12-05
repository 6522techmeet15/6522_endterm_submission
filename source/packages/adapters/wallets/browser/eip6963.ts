import type { Eip1193Provider } from "./eip1193-wallet.js";

/**
 * Browser wallets found through EIP-6963: each extension announces itself (name, icon, reverse-DNS
 * id) with its own provider, so the user can pick one even when several are installed. A browser
 * with only the older `window.ethereum` gets one entry for it.
 *
 * Everything an extension announces is untrusted text: names are cleaned and shortened, icons are
 * kept only as image data URLs (shown with <img>, which runs no scripts, even for SVG), and the id
 * is checked against the reverse-DNS form. Any extension can claim any name, so the page shows the id
 * next to the name.
 */
export interface BrowserWallet {
  /** The announced reverse-DNS id (`io.metamask`, `io.rabby`), or `injected` for `window.ethereum`. */
  readonly id: string;
  readonly name: string;
  /** An image data URL, or null. */
  readonly icon: string | null;
  /** MetaMask, by its announced id or (for `window.ethereum`) its flag: its own features need it. */
  readonly metaMask: boolean;
  readonly provider: Eip1193Provider;
}

export const INJECTED_ID = "injected";
const ANNOUNCE = "eip6963:announceProvider";
const REQUEST = "eip6963:requestProvider";

const RDNS = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,6}$/;
const ICON = /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,][\x21-\x7e]{1,200000}$/;
const MAX_NAME = 40;

/** Ids are saved as `browser:<id>` in the chat server's state, which keeps values up to 100 characters. */
const MAX_ID = 64;

export function isBrowserWalletId(value: string): boolean {
  return value === INJECTED_ID || (value.length <= MAX_ID && RDNS.test(value));
}

/** Known MetaMask builds; MetaMask's own features (permissions, smart-account upgrade) need one of them. */
export function isMetaMaskId(id: string): boolean {
  return id === "io.metamask" || id.startsWith("io.metamask.");
}

/** Names the app itself gives well-known wallets (by announced id), for the chat and the cards. */
const KNOWN_NAMES: Readonly<Record<string, string>> = {
  "io.metamask": "MetaMask",
  "io.metamask.flask": "MetaMask Flask",
  "io.rabby": "Rabby",
  "com.coinbase.wallet": "Coinbase Wallet",
  "com.brave.wallet": "Brave Wallet",
  "me.rainbow": "Rainbow",
  "com.okex.wallet": "OKX Wallet",
  "app.phantom": "Phantom",
  "com.trustwallet.app": "Trust Wallet",
  "io.zerion.wallet": "Zerion",
  "sh.frame": "Frame",
};

/** The app's own name for a wallet (never the one it announced), or null for one it does not know. */
export function knownWalletName(wallet: Pick<BrowserWallet, "id" | "metaMask">): string | null {
  return Object.hasOwn(KNOWN_NAMES, wallet.id) ? KNOWN_NAMES[wallet.id]! : wallet.id === INJECTED_ID && wallet.metaMask ? "MetaMask" : null;
}

const cleanName = (value: string): string =>
  value
    .replace(/[\p{C}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);

const isProvider = (value: unknown): value is Eip1193Provider =>
  typeof value === "object" && value !== null && typeof (value as { request?: unknown }).request === "function";

/** One `eip6963:announceProvider` event's detail as a BrowserWallet, or null when it is not one. */
export function readAnnouncement(detail: unknown): BrowserWallet | null {
  if (typeof detail !== "object" || detail === null) return null;
  const { info, provider } = detail as { info?: unknown; provider?: unknown };
  if (typeof info !== "object" || info === null || !isProvider(provider)) return null;
  const { rdns, name, icon } = info as { rdns?: unknown; name?: unknown; icon?: unknown };
  if (typeof rdns !== "string" || !isBrowserWalletId(rdns.toLowerCase()) || rdns.toLowerCase() === INJECTED_ID) return null;
  const id = rdns.toLowerCase();
  const shown = typeof name === "string" ? cleanName(name) : "";
  return { id, name: shown || id, icon: typeof icon === "string" && ICON.test(icon) ? icon : null, metaMask: isMetaMaskId(id), provider };
}

/** The older `window.ethereum`, used only when no wallet announced itself. */
function injectedWallet(win: { ethereum?: unknown }): BrowserWallet | null {
  const injected = win.ethereum as (Eip1193Provider & { isMetaMask?: unknown }) | undefined;
  if (!isProvider(injected)) return null;
  const metaMask = injected.isMetaMask === true;
  return { id: INJECTED_ID, name: metaMask ? "MetaMask" : "Browser wallet", icon: null, metaMask, provider: injected };
}

type DiscoveryWindow = { ethereum?: unknown; addEventListener?: unknown; dispatchEvent?: unknown };

/**
 * Listens for wallets for as long as the page is open: most answer the request at once, some
 * extensions load later and announce then. `wrap` is applied once to each provider (the page's
 * network log). The first announcement of an id wins, so a later extension cannot replace a wallet
 * the user already chose.
 */
export class BrowserWallets {
  readonly #byId = new Map<string, BrowserWallet>();
  readonly #listeners = new Set<() => void>();
  readonly #win: DiscoveryWindow;
  readonly #wrap: (p: Eip1193Provider, name: string) => Eip1193Provider;
  #injected: BrowserWallet | null | undefined;

  constructor(win: DiscoveryWindow, wrap: (p: Eip1193Provider, name: string) => Eip1193Provider = (p) => p) {
    this.#win = win;
    this.#wrap = wrap;
    if (typeof win.addEventListener !== "function" || typeof win.dispatchEvent !== "function") return;
    (win.addEventListener as Window["addEventListener"])(ANNOUNCE, (event: Event) => this.#add((event as CustomEvent).detail));
    if (typeof Event === "function") (win.dispatchEvent as Window["dispatchEvent"])(new Event(REQUEST));
  }

  #add(detail: unknown): void {
    const wallet = readAnnouncement(detail);
    if (!wallet || this.#byId.has(wallet.id)) return;
    this.#byId.set(wallet.id, { ...wallet, provider: this.#wrap(wallet.provider, wallet.name) });
    this.#listeners.forEach((l) => l());
  }

  /** Announced wallets in the order they came, or the `window.ethereum` one when none did. */
  list(): readonly BrowserWallet[] {
    if (this.#byId.size > 0) return [...this.#byId.values()];
    const injected = this.#injectedWallet();
    return injected ? [injected] : [];
  }

  /** A wallet by id; `injected` stays reachable after others announce, so a chosen one keeps working. */
  get(id: string): BrowserWallet | null {
    return id === INJECTED_ID ? this.#injectedWallet() : (this.#byId.get(id) ?? null);
  }

  #injectedWallet(): BrowserWallet | null {
    if (this.#injected === undefined) {
      const found = injectedWallet(this.#win);
      this.#injected = found && { ...found, provider: this.#wrap(found.provider, found.name) };
    }
    return this.#injected;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
