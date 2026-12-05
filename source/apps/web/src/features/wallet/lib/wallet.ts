import qrcode from "qrcode-generator";
import type { KeyValueStorage } from "../../../lib/utils.js";
import type { Eip1193Provider } from "#packages/adapters/wallets/browser/eip1193-wallet.js";
import { isBrowserWalletId, knownWalletName, type BrowserWallet } from "#packages/adapters/wallets/browser/eip6963.js";
import type { WalletIdentity } from "#packages/core/wallet/index.js";
import { SwitchableProvider } from "#packages/adapters/wallets/browser/switchable-provider.js";
import type { WalletConnectConnection } from "#packages/adapters/wallets/walletconnect/walletconnect.js";
import { createChanges } from "../../../lib/utils.js";

/**
 * Which wallet the user connected last: one in this browser (`browser:<id>`, the id it announced) or
 * a phone wallet over WalletConnect. Only this is kept here, so a reload reconnects the same wallet;
 * the WalletConnect library keeps its own session record. Storage is not trusted: anything else
 * reads as "not chosen". A bare `browser` (saved before wallets were told apart) means "any".
 */
export const WALLET_SOURCE_KEY = "ethps.wallet-source.v1";

export type WalletSource = "browser" | "phone";
type Saved = { source: "phone" } | { source: "browser"; id: string | null };

function loadSaved(storage: KeyValueStorage | null): Saved | null {
  try {
    const raw = storage?.getItem(WALLET_SOURCE_KEY);
    if (raw === "phone") return { source: "phone" };
    if (raw === "browser") return { source: "browser", id: null };
    if (raw?.startsWith("browser:") && isBrowserWalletId(raw.slice(8))) return { source: "browser", id: raw.slice(8) };
    return null;
  } catch {
    return null;
  }
}

export function loadWalletSource(storage: KeyValueStorage | null): WalletSource | null {
  return loadSaved(storage)?.source ?? null;
}

/** Saves the choice (null forgets it; `browserId` names the browser wallet). Returns false when the browser blocks storage. */
export function saveWalletSource(storage: KeyValueStorage | null, source: WalletSource | null, browserId?: string): boolean {
  if (!storage) return false;
  try {
    if (source === null) storage.removeItem(WALLET_SOURCE_KEY);
    else storage.setItem(WALLET_SOURCE_KEY, source === "browser" && browserId ? `browser:${browserId}` : source);
    return true;
  } catch {
    return false;
  }
}

/** Pixels per QR module. A WalletConnect link (about 190 characters) makes a 57-module code: 260px with the margin. */
const QR_CELL_PX = 4;

/**
 * The pairing link as a QR code image (a GIF data URL, allowed by the page's `img-src data:`).
 * Only WalletConnect `wc:` links are drawn; anything else returns null. The margin is the 4-module
 * white border scanners need (qrcode-generator takes it in pixels). Show the image at its own size:
 * scaling it unevenly would blur the modules.
 */
export function pairingQrDataUrl(uri: string): string | null {
  if (!/^wc:[\x21-\x7e]{1,2000}$/.test(uri)) return null;
  const qr = qrcode(0, "M");
  qr.addData(uri);
  qr.make();
  return qr.createDataURL(QR_CELL_PX, 4 * QR_CELL_PX);
}

/** The user's own address as a QR code, for Receive; only a plain 0x address is drawn. */
export function addressQrDataUrl(address: string): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const qr = qrcode(0, "M");
  qr.addData(address);
  qr.make();
  return qr.createDataURL(QR_CELL_PX, 4 * QR_CELL_PX);
}

export type PhoneWallet = Eip1193Provider &
  Pick<WalletConnectConnection, "hasSession" | "peerName" | "pair" | "cancelPairing" | "disconnect" | "onDisconnect"> &
  Partial<Pick<WalletConnectConnection, "approvedMethods">>;

/** The wallets in this browser (EIP-6963), as `BrowserWallets` finds them. */
export interface BrowserWalletList {
  list(): readonly BrowserWallet[];
  get(id: string): BrowserWallet | null;
  onChange(listener: () => void): () => void;
}

type Deps = {
  browsers: BrowserWalletList;
  /** Starts the WalletConnect client; null when phone wallets are not set up. */
  openPhone: (() => Promise<PhoneWallet>) | null;
  storage: KeyValueStorage | null;
  /** The phone ended the session on its own. */
  onPhoneDisconnected: () => void;
};

/** How long a reload waits for a saved phone session before going on without it. */
const PHONE_RESTORE_TIMEOUT_MS = 10_000;

/** Which wallet (one in this browser, or a phone over WalletConnect) is behind the one provider every check uses. */
export class WalletConnection {
  readonly provider = new SwitchableProvider();
  readonly changes = createChanges();
  #deps: Deps;
  #phone: PhoneWallet | null = null;
  #source: WalletSource | null = null;
  #browser: BrowserWallet | null = null;
  /** Set by restore() while the saved browser wallet has not announced itself yet (some extensions load late). */
  #awaiting: string | null = null;
  /** Whether a request is open in the current wallet right now (set by the page: a transfer being sent, a wallet request, a limit order's steps). */
  #requestOpen: () => boolean = () => false;
  /** Bumped on every new or abandoned pairing, so a late QR code or result from an old one is ignored. */
  #attempt = 0;

  constructor(deps: Deps) {
    this.#deps = deps;
    deps.browsers.onChange(() => {
      const late = this.#awaiting && this.#source === null ? deps.browsers.get(this.#awaiting) : null;
      if (late) {
        this.#awaiting = null;
        void this.#useBrowser(late).then(() => this.changes.notify());
      } else {
        this.changes.notify();
      }
    });
  }

  get source(): WalletSource | null {
    return this.#source;
  }
  /** The wallets this browser offers, in the order they announced themselves. */
  get browserWallets(): readonly BrowserWallet[] {
    return this.#deps.browsers.list();
  }
  get browserAvailable(): boolean {
    return this.browserWallets.length > 0;
  }
  /** The browser wallet in use, or null (none, or a phone). Its name and icon are untrusted: show them escaped. */
  get browserWallet(): BrowserWallet | null {
    return this.#source === "browser" ? this.#browser : null;
  }
  /** MetaMask in this browser: its permissions and smart-account upgrade need it. */
  get metaMask(): boolean {
    return this.browserWallet?.metaMask === true;
  }
  /** A request is open in the current wallet: changing wallets or the page's network must wait for it. */
  get requestOpen(): boolean {
    return this.#source !== null && this.#requestOpen();
  }
  /** The page tells the connection how to see that a request is open in the wallet (main.tsx). */
  whileRequestOpen(check: () => boolean): void {
    this.#requestOpen = check;
  }

  /**
   * Why the wallet cannot be changed now, or null. A request already open in the current wallet stays
   * there whatever this page does: switching would leave it to be confirmed in a wallet the user left.
   */
  get switchBlocked(): string | null {
    if (!this.requestOpen) return null;
    const name = this.#source === "phone" ? "your phone wallet" : (this.#browser?.name ?? "your wallet");
    return `A request is open in ${name}. Confirm or reject it there first: changing wallets would not cancel it.`;
  }

  #assertCanSwitch(to: "phone" | BrowserWallet): void {
    const same = to === "phone" ? this.#source === "phone" : this.#source === "browser" && this.#browser?.id === to.id;
    const blocked = same ? null : this.switchBlocked;
    if (blocked) throw new Error(blocked);
  }

  /** What the model and the cards are told about the wallet: the name the app gives it, never the name it announced. */
  identity(): WalletIdentity {
    if (this.#source === "phone") return { kind: "phone", name: "your phone wallet", metaMask: false };
    const browser = this.browserWallet;
    if (!browser) return { kind: "none", name: "your wallet", metaMask: true };
    return { kind: "browser", name: knownWalletName(browser) ?? "your browser wallet", metaMask: browser.metaMask };
  }

  /** No wallet chosen yet, or MetaMask in this browser: MetaMask's permissions may be offered. */
  get metaMaskFeatures(): boolean {
    return this.#source === null || this.metaMask;
  }
  get phoneConfigured(): boolean {
    return this.#deps.openPhone !== null;
  }
  /** A phone wallet's approved methods (null: a browser wallet, or a phone that did not list them). */
  get approvedMethods(): readonly string[] | null {
    return this.#source === "phone" ? (this.#phone?.approvedMethods ?? null) : null;
  }
  /** Untrusted text from the phone: show it escaped, never in the chat. */
  get phoneName(): string | null {
    return this.#phone?.peerName ?? null;
  }

  async #openPhone(): Promise<PhoneWallet> {
    if (this.#phone) return this.#phone;
    if (!this.#deps.openPhone) throw new Error("Phone wallets are not set up here.");
    const phone = await this.#deps.openPhone();
    phone.onDisconnect(() => {
      if (this.#source !== "phone") return;
      this.#setSource(null);
      void this.provider.use(null).then(() => this.changes.notify());
      this.#deps.onPhoneDisconnected();
    });
    this.#phone = phone;
    return phone;
  }

  #setSource(source: WalletSource | null, save = true): void {
    this.#source = source;
    if (save) saveWalletSource(this.#deps.storage, source);
  }

  async #useBrowser(wallet: BrowserWallet): Promise<void> {
    this.#source = "browser";
    this.#browser = wallet;
    await this.provider.use(wallet.provider);
  }

  /**
   * The wallet the user chose before this reload, and only that one: its phone session, or the saved
   * browser wallet once it is there. Nothing saved, an ended phone session or a wallet that is gone
   * means no wallet: the app never picks one, or swaps in another, without the user.
   */
  async restore(): Promise<void> {
    try {
      await this.#restore();
    } finally {
      this.changes.notify(); // what shows the wallet (its name, what it can do) reads it again
    }
  }

  async #restore(): Promise<void> {
    const saved = loadSaved(this.#deps.storage);
    if (saved?.source === "phone" && this.phoneConfigured) {
      try {
        const phone = await Promise.race([
          this.#openPhone(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), PHONE_RESTORE_TIMEOUT_MS)),
        ]);
        if (phone.hasSession) {
          this.#source = "phone";
          await this.provider.use(phone);
          return;
        }
      } catch {
        // WalletConnect unreachable: no wallet. Never another one in its place; the user chooses again.
      }
      saveWalletSource(this.#deps.storage, null);
      this.#deps.onPhoneDisconnected();
      return;
    }
    if (saved?.source !== "browser") return; // nothing chosen yet: the user picks a wallet with Connect wallet
    // A bare "browser" was saved when MetaMask was the only browser wallet, so it means MetaMask.
    const wallet = saved.id ? this.#deps.browsers.get(saved.id) : (this.browserWallets.find((w) => w.metaMask) ?? null);
    if (wallet) await this.#useBrowser(wallet);
    else if (saved.id) this.#awaiting = saved.id;
  }

  /** Switches to the browser wallet `id` and asks it for the account (`connect`). Throws what the wallet refused. */
  async connectBrowser(id: string, connect: () => Promise<unknown>): Promise<void> {
    const wallet = this.#deps.browsers.get(id);
    if (!wallet) throw new Error("That wallet is no longer offered by this browser. Reload the page and choose again.");
    this.#assertCanSwitch(wallet);
    this.#awaiting = null;
    try {
      if (this.#source === "phone") {
        // Cleared first: a switch the user chose must not be reported as the phone disconnecting.
        this.#source = null;
        await this.#phone?.disconnect().catch(() => undefined);
      }
      await this.#useBrowser(wallet);
      await connect();
      saveWalletSource(this.#deps.storage, "browser", wallet.id);
    } finally {
      this.changes.notify();
    }
  }

  /**
   * Pairs a phone by QR code (`onUri` gets the code's link). True once connected; false when the user
   * abandoned this attempt meanwhile. Throws only for the current attempt.
   */
  async connectPhone(onUri: (uri: string) => void): Promise<boolean> {
    this.#assertCanSwitch("phone");
    const attempt = ++this.#attempt;
    try {
      const phone = await this.#openPhone();
      if (attempt !== this.#attempt) return false;
      if (!phone.hasSession) await phone.pair((uri) => attempt === this.#attempt && onUri(uri));
      if (attempt !== this.#attempt) return false;
      this.#awaiting = null;
      this.#source = "phone";
      await this.provider.use(phone);
      saveWalletSource(this.#deps.storage, "phone");
      return true;
    } catch (error) {
      if (attempt === this.#attempt) throw error;
      return false;
    } finally {
      this.changes.notify();
    }
  }

  /** The user closed the connect dialog or went back: any pairing in progress is abandoned. */
  stopPairing(): void {
    this.#attempt++;
    this.#phone?.cancelPairing();
  }

  /** Ends a phone session on both sides, or asks the browser wallet (`forgetBrowser`) to forget this site. */
  async disconnect(forgetBrowser: () => Promise<void>): Promise<void> {
    try {
      if (this.#source === "phone") {
        this.#setSource(null); // first, so the session-end notice is not shown twice
        await this.#phone?.disconnect();
        await this.provider.use(null);
      } else {
        await forgetBrowser();
      }
    } finally {
      this.changes.notify();
    }
  }
}

/** What moving the page to another network needs (the network hook passes the page's own). */
export interface NetworkMove {
  /** Saves the pick for the next page load; false when the browser blocked it. */
  readonly save: (key: string) => boolean;
  /** Asks the wallet to switch too; null when no wallet is connected or it is already there. */
  readonly switchWallet: (() => Promise<void>) | null;
  /** Leaves the open chat closed, so the next load starts a new one. */
  readonly newChat: () => void;
  readonly reload: () => void;
}

/**
 * Moves the page to network `key`: saves the pick, asks the wallet to switch too, starts a new chat and reloads, so
 * everything built per network (controller, checks, cards) starts fresh. The wallet may refuse: the reloaded page
 * then shows the wrong-network notice. A chat is not carried over: its earlier requests were about the old network.
 * False when the pick could not be saved (nothing changed).
 */
export async function moveToNetwork(key: string, move: NetworkMove): Promise<boolean> {
  if (!move.save(key)) return false;
  await move.switchWallet?.().catch(() => undefined);
  move.newChat();
  move.reload();
  return true;
}

/** What the page knows about the connected account (AccessController.getWalletInfo) that decides the upgrade. */
export interface UpgradeFacts {
  readonly onExpectedNetwork: boolean;
  readonly metamaskSmartAccount?: boolean;
  readonly accountType: string | null;
}

/**
 * Whether MetaMask's smart-account upgrade can be offered: only MetaMask in this browser can do it, and only for a
 * plain account on the app's network. Another smart account or a contract cannot. The account menu, Settings and a
 * permission card that waits for the upgrade all ask this, so they always agree.
 */
export function canUpgradeToSmartAccount(info: UpgradeFacts, metaMask: boolean): boolean {
  return metaMask && info.onExpectedNetwork && info.metamaskSmartAccount !== true && info.accountType === "eoa";
}
