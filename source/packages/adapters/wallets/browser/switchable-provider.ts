import { AccessLayerError } from "../../../shared/errors/errors.js";
import type { Eip1193Provider } from "./eip1193-wallet.js";

type Listener = (...args: unknown[]) => void;

export const NO_WALLET_CHOSEN_MESSAGE =
  "No wallet is connected. Click Connect wallet and choose a wallet in this browser or a phone wallet, then try again.";

/**
 * One EIP-1193 provider whose source the user picks: the browser extension or a phone wallet over
 * WalletConnect. The wallet adapter and the access controller keep this one object, so every check
 * is the same whichever wallet signs.
 *
 * Listeners move with a switch. After a switch they hear the new source's account and chain, so
 * proposals made for the old account are invalidated exactly as when the user changes accounts in
 * MetaMask. With no source, `eth_accounts` is empty and every other request fails with a message.
 */
export class SwitchableProvider implements Eip1193Provider {
  #current: Eip1193Provider | null = null;
  readonly #listeners = new Map<string, Set<Listener>>();

  get current(): Eip1193Provider | null {
    return this.#current;
  }

  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown> {
    const current = this.#current;
    if (current) return current.request(args);
    if (args.method === "eth_accounts") return Promise.resolve([]);
    return Promise.reject(new AccessLayerError("WALLET_NOT_CONNECTED", NO_WALLET_CHOSEN_MESSAGE));
  }

  on(event: string, listener: Listener): this {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    if (!set.has(listener)) {
      set.add(listener);
      this.#current?.on?.(event, listener);
    }
    return this;
  }

  removeListener(event: string, listener: Listener): this {
    if (this.#listeners.get(event)?.delete(listener)) this.#current?.removeListener?.(event, listener);
    return this;
  }

  /** Makes `next` the source (null: none), then tells listeners its account and chain. */
  async use(next: Eip1193Provider | null): Promise<void> {
    const previous = this.#current;
    if (next === previous) return;
    for (const [event, set] of this.#listeners) {
      for (const listener of set) {
        previous?.removeListener?.(event, listener);
        next?.on?.(event, listener);
      }
    }
    this.#current = next;
    let accounts: unknown = [];
    let chainId: unknown;
    if (next) {
      accounts = await next.request({ method: "eth_accounts" }).catch(() => []);
      chainId = await next.request({ method: "eth_chainId" }).catch(() => undefined);
    }
    if (this.#current !== next) return; // switched again while reading; that switch announces itself
    this.#emit("accountsChanged", Array.isArray(accounts) ? accounts : []);
    if (typeof chainId === "string") this.#emit("chainChanged", chainId);
  }

  #emit(event: string, value: unknown): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      try {
        listener(value);
      } catch {
        // One listener failing must not stop the others from hearing about the switch.
      }
    }
  }
}
