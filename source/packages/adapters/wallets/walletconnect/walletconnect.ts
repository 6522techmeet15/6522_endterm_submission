import { AccessLayerError, fromProviderError } from "../../../shared/errors/errors.js";
import type { Eip1193Provider } from "../browser/eip1193-wallet.js";

type Listener = (...args: unknown[]) => void;

/** The part of `@walletconnect/universal-provider` this adapter uses (a fake stands in for it in tests). */
export interface UniversalProviderLike {
  readonly session?:
    | { readonly peer?: { readonly metadata?: { readonly name?: unknown } }; readonly namespaces?: { readonly eip155?: { readonly methods?: unknown } } }
    | undefined;
  connect(opts: { readonly optionalNamespaces: Record<string, unknown> }): Promise<unknown>;
  request(args: { method: string; params?: unknown }, chain?: string): Promise<unknown>;
  disconnect(): Promise<void>;
  abortPairingAttempt?(): void;
  on(event: string, listener: Listener): void;
  removeListener(event: string, listener: Listener): void;
}

/**
 * Wallet methods the phone is asked to allow, and the only ones this adapter sends to it. Plain reads
 * (NODE_READS: balances, gas estimates, receipts) go straight to the RPC URL. The library would route
 * by what the phone *approved*, and MetaMask Mobile approves reads too: they would then wait on the
 * phone, and hang while its app is in the background. The one signing method is
 * `eth_signTypedData_v4`, for limit orders: the phone shows the order, and the limit-order controller
 * checks that the signature matches the order the page showed before anything is sent to CoW.
 */
export const WALLETCONNECT_METHODS: readonly string[] = Object.freeze([
  "eth_sendTransaction",
  "eth_signTypedData_v4",
  "wallet_switchEthereumChain",
  "wallet_addEthereumChain",
  "wallet_sendCalls",
  "wallet_getCallsStatus",
  "wallet_getCapabilities",
]);

/**
 * Network reads sent to the RPC URL (the chat server's relay passes the same list). Any other method
 * is refused here with a message naming what the phone cannot do, instead of being sent to the relay,
 * which would refuse it with a message about the page.
 */
export const NODE_READS: readonly string[] = Object.freeze([
  "eth_blockNumber",
  "eth_getBalance",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_getBlockByNumber",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_getCode",
  "eth_getLogs",
]);
export const WALLETCONNECT_EVENTS: readonly string[] = Object.freeze(["accountsChanged", "chainChanged"]);

/** A WalletConnect Cloud project ID is 32 hexadecimal characters. */
export const isWalletConnectProjectId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

export interface WalletConnectOptions {
  readonly projectId: string;
  /** The only chain the session asks for: the app's configured network. */
  readonly chainId: number;
  /** The network's node, given to the phone's session. Empty uses WalletConnect's own RPC service for this chain. */
  readonly rpcUrl?: string;
  /** Where the page's plain reads go (the chat server's network relay). Default: rpcUrl, as above. */
  readonly readUrl?: string;
  /** Shown on the phone when it asks the user to connect. */
  readonly metadata: { readonly name: string; readonly description: string; readonly url: string; readonly icons: readonly string[] };
  /** Sends plain reads (tests pass a fake). Defaults to the browser's fetch. */
  readonly fetch?: typeof fetch;
  /** Creates the provider. The default loads the library only now, so the page talks to no relay until it is needed. */
  readonly load?: (projectId: string, metadata: WalletConnectOptions["metadata"]) => Promise<UniversalProviderLike>;
}

async function loadUniversalProvider(projectId: string, metadata: WalletConnectOptions["metadata"]): Promise<UniversalProviderLike> {
  const { UniversalProvider } = await import("@walletconnect/universal-provider");
  // telemetryEnabled: false keeps usage events from being sent to WalletConnect's analytics service.
  return (await UniversalProvider.init({ projectId, metadata: { ...metadata, icons: [...metadata.icons] }, telemetryEnabled: false, logger: "error" })) as unknown as UniversalProviderLike;
}

export const PHONE_NOT_CONNECTED_MESSAGE =
  "Your phone wallet is not connected. Click Connect wallet, choose Phone wallet and scan the QR code, then try again.";
export const PAIRING_FAILED_MESSAGE =
  "Your phone wallet did not connect: the QR code expired or the request was declined. Click Connect wallet to get a new code, then approve the connection on your phone.";
export const READ_FAILED_MESSAGE =
  "ETHPS could not read from the network (balances, gas, transaction status). Check your internet connection, then try again. If it keeps failing, set VITE_RPC_URL in .env to another node address for this network and restart the page server.";
export const WALLETCONNECT_UNAVAILABLE_MESSAGE =
  "ETHPS could not reach WalletConnect to connect a phone wallet. Check your internet connection, then try again, or connect MetaMask in this browser instead.";

export const AUTOMATIC_PAYMENTS_NEED_METAMASK_MESSAGE =
  "Automatic payments need MetaMask in this browser. Phone wallets cannot grant these permissions. Connect MetaMask to set them up.";
export const PHONE_UNSUPPORTED_MESSAGE =
  "Your phone wallet did not allow this kind of request when it connected, so nothing was sent. Choose another wallet with Connect wallet (top right), or do it another way (a swap instead of a limit order, or payments one at a time).";

/** `wallet_watchAsset` refused: the user adds the token in the phone's own app. */
export function watchAssetOnPhoneMessage(params: unknown): string {
  const address = (params as { options?: { address?: unknown } } | null)?.options?.address;
  const where = typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address) ? ` (token address ${address})` : "";
  return `Your phone wallet cannot add tokens from this page. Add the token in your wallet app instead${where}.`;
}

/** The ERC-7715 permission methods behind automatic payments: MetaMask in the browser only. */
const PERMISSION_METHODS: readonly string[] = [
  "wallet_requestExecutionPermissions",
  "wallet_getSupportedExecutionPermissions",
  "wallet_getGrantedExecutionPermissions",
];

/** How long a plain read may take before the user is told the network did not answer. */
export const READ_TIMEOUT_MS = 20_000;

/**
 * How long the phone may take to say whether it sends calls together. Callers treat no answer as
 * "no": a swap and its approval then go one after the other instead of waiting on a phone whose
 * app is in the background.
 */
export const CAPABILITIES_TIMEOUT_MS = 5_000;

/** WalletConnect's public RPC service for a chain, used for reads when the network has no RPC URL. */
export const walletConnectRpcUrl = (chainId: number, projectId: string): string =>
  `https://rpc.walletconnect.org/v1/?chainId=eip155:${chainId}&projectId=${encodeURIComponent(projectId)}`;

/** Methods the provider answers itself from the session, without the phone or the network. */
const SESSION_METHODS: readonly string[] = ["eth_accounts", "eth_requestAccounts", "eth_chainId"];

const toHexChainId = (value: unknown): unknown => {
  if (typeof value === "number" && Number.isSafeInteger(value)) return `0x${value.toString(16)}`;
  if (typeof value === "string" && /^eip155:\d+$/.test(value)) return `0x${Number(value.slice(7)).toString(16)}`;
  if (typeof value === "string" && /^\d+$/.test(value)) return `0x${Number(value).toString(16)}`;
  return value;
};

/**
 * A phone wallet connected over WalletConnect v2, presented as an EIP-1193 provider so the same
 * `Eip1193Wallet` and access controller work with it. Keys stay on the phone: this page only sends
 * requests through WalletConnect's relay and the phone asks the user to confirm each transaction.
 *
 * The provider reports the chain as a number; this adapter turns it into the hex string EIP-1193
 * uses. `wallet_revokePermissions` (the app's Disconnect) ends the WalletConnect session.
 */
export class WalletConnectConnection implements Eip1193Provider {
  readonly #provider: UniversalProviderLike;
  readonly #chain: string;
  readonly #chainId: number;
  readonly #rpcUrl: string;
  readonly #readUrl: string;
  readonly #fetch: typeof fetch;
  #readId = 0;
  readonly #wrapped = new Map<string, Map<Listener, Listener>>();
  readonly #disconnectListeners = new Set<() => void>();
  /** The end of the current session was announced already (both "session_delete" and "disconnect" fire). */
  #endAnnounced = false;

  private constructor(provider: UniversalProviderLike, options: WalletConnectOptions) {
    this.#provider = provider;
    this.#chainId = options.chainId;
    this.#chain = `eip155:${options.chainId}`;
    this.#rpcUrl = options.rpcUrl ?? "";
    this.#readUrl = options.readUrl || this.#rpcUrl || walletConnectRpcUrl(options.chainId, options.projectId);
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    // The phone ended the session (or it expired): listeners hear "no account", like a MetaMask disconnect.
    provider.on("session_delete", () => this.#ended());
    provider.on("disconnect", () => this.#ended());
  }

  /** Starts the WalletConnect client. A session saved by an earlier visit is restored (`hasSession`). */
  static async open(options: WalletConnectOptions): Promise<WalletConnectConnection> {
    if (!isWalletConnectProjectId(options.projectId)) {
      throw new AccessLayerError("NO_PROVIDER", "Phone wallets are not set up here: wallet.walletconnect_project_id (VITE_WALLETCONNECT_PROJECT_ID) is missing or not a 32-character project ID. Set it in ethps.local.toml, then restart the page server.");
    }
    let provider: UniversalProviderLike;
    try {
      provider = await (options.load ?? loadUniversalProvider)(options.projectId, options.metadata);
    } catch {
      throw new AccessLayerError("DISCONNECTED", WALLETCONNECT_UNAVAILABLE_MESSAGE);
    }
    return new WalletConnectConnection(provider, options);
  }

  get hasSession(): boolean {
    return this.#provider.session !== undefined && this.#provider.session !== null;
  }

  /**
   * The methods the phone approved for this session (its WalletConnect `eip155` namespace), or null
   * when it did not list them. A method it did not approve is refused here, with what to do instead.
   */
  get approvedMethods(): readonly string[] | null {
    const methods = this.#provider.session?.namespaces?.eip155?.methods;
    return Array.isArray(methods) ? methods.filter((m): m is string => typeof m === "string") : null;
  }

  /** The wallet's own name as it told WalletConnect (untrusted text: escape before showing). */
  get peerName(): string | null {
    const name = this.#provider.session?.peer?.metadata?.name;
    return typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : null;
  }

  /**
   * Asks for a session on the configured chain only. `onUri` receives the pairing link to show as a
   * QR code; the promise settles when the phone approves or declines, or the link expires.
   */
  async pair(onUri: (uri: string) => void): Promise<void> {
    const handler: Listener = (uri) => {
      if (typeof uri === "string" && uri.startsWith("wc:")) onUri(uri);
    };
    this.#provider.on("display_uri", handler);
    try {
      await this.#provider.connect({
        optionalNamespaces: {
          eip155: {
            chains: [this.#chain],
            methods: [...WALLETCONNECT_METHODS],
            events: [...WALLETCONNECT_EVENTS],
            ...(this.#rpcUrl ? { rpcMap: { [this.#chainId]: this.#rpcUrl } } : {}),
          },
        },
      });
    } catch (err) {
      const rejected = fromProviderError(err);
      if (rejected.code === "USER_REJECTED") throw new AccessLayerError("USER_REJECTED", "You declined the connection on your phone, so nothing was connected. Click Connect wallet to try again.");
      throw new AccessLayerError("WALLET_NOT_CONNECTED", PAIRING_FAILED_MESSAGE);
    } finally {
      this.#provider.removeListener("display_uri", handler);
    }
    if (!this.hasSession) throw new AccessLayerError("WALLET_NOT_CONNECTED", PAIRING_FAILED_MESSAGE);
    this.#endAnnounced = false;
  }

  /** Stops waiting for a QR code scan (the user closed the dialog). */
  cancelPairing(): void {
    try {
      this.#provider.abortPairingAttempt?.();
    } catch {
      // Nothing was paired; there is nothing left to stop.
    }
  }

  async request(args: { method: string; params?: readonly unknown[] }): Promise<unknown> {
    if (!this.hasSession) {
      if (args.method === "eth_accounts") return [];
      if (args.method === "wallet_revokePermissions") return null;
      throw new AccessLayerError("WALLET_NOT_CONNECTED", PHONE_NOT_CONNECTED_MESSAGE);
    }
    if (args.method === "wallet_revokePermissions") {
      await this.disconnect();
      return null;
    }
    if (!WALLETCONNECT_METHODS.includes(args.method) && !SESSION_METHODS.includes(args.method)) {
      if (NODE_READS.includes(args.method)) return this.#read(args);
      throw this.#unsupported(args);
    }
    const approved = this.approvedMethods;
    if (approved && !SESSION_METHODS.includes(args.method) && !approved.includes(args.method)) {
      if (args.method === "wallet_getCapabilities") throw new AccessLayerError("UNSUPPORTED_METHOD", "Your phone wallet did not say whether it can send calls together.");
      throw this.#unsupported(args);
    }
    const sent = this.#provider.request(args.params ? { method: args.method, params: [...args.params] } : { method: args.method }, this.#chain);
    const result = args.method === "wallet_getCapabilities" ? await this.#withinCapabilitiesTimeout(sent) : await sent;
    return args.method === "eth_chainId" ? toHexChainId(result) : result;
  }

  /** A method the phone was not asked for and the network does not answer: what the user can do instead. */
  #unsupported(args: { method: string; params?: unknown }): AccessLayerError {
    if (PERMISSION_METHODS.includes(args.method)) return new AccessLayerError("UNSUPPORTED_METHOD", AUTOMATIC_PAYMENTS_NEED_METAMASK_MESSAGE);
    if (args.method === "wallet_watchAsset") return new AccessLayerError("UNSUPPORTED_METHOD", watchAssetOnPhoneMessage(args.params));
    return new AccessLayerError("UNSUPPORTED_METHOD", PHONE_UNSUPPORTED_MESSAGE);
  }

  async #withinCapabilitiesTimeout(sent: Promise<unknown>): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AccessLayerError("UNSUPPORTED_METHOD", "Your phone wallet did not say whether it can send calls together.")), CAPABILITIES_TIMEOUT_MS);
    });
    try {
      return await Promise.race([sent, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  on(event: string, listener: Listener): this {
    const wrapped: Listener = event === "chainChanged" ? (value) => listener(toHexChainId(value)) : listener;
    let byListener = this.#wrapped.get(event);
    if (!byListener) this.#wrapped.set(event, (byListener = new Map()));
    byListener.set(listener, wrapped);
    this.#provider.on(event, wrapped);
    return this;
  }

  removeListener(event: string, listener: Listener): this {
    const wrapped = this.#wrapped.get(event)?.get(listener);
    if (wrapped) {
      this.#wrapped.get(event)!.delete(listener);
      this.#provider.removeListener(event, wrapped);
    }
    return this;
  }

  /** Called when the session ends from either side (Disconnect here, or in the phone wallet). */
  onDisconnect(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => void this.#disconnectListeners.delete(listener);
  }

  /** Ends the session on both sides. The phone wallet then shows this site as disconnected. */
  async disconnect(): Promise<void> {
    if (!this.hasSession) return;
    try {
      await this.#provider.disconnect();
    } finally {
      this.#ended();
    }
  }

  /** A plain JSON-RPC read to the network, never through the phone. */
  async #read(args: { method: string; params?: readonly unknown[] }): Promise<unknown> {
    let body: unknown;
    try {
      const response = await this.#fetch(this.#readUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#readId, method: args.method, params: args.params ? [...args.params] : [] }),
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      // error-message-ok: internal only, caught just below and replaced by READ_FAILED_MESSAGE
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = await response.json();
    } catch (err) {
      if (err instanceof AccessLayerError) throw err; // the fetch's own message (the network relay's)
      throw new AccessLayerError("DISCONNECTED", READ_FAILED_MESSAGE);
    }
    const reply = body as { result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } } | null;
    if (reply && typeof reply === "object" && reply.error && typeof reply.error === "object") {
      // Same shape as an injected wallet's error, so a revert or bad request is explained the same way.
      // error-message-ok: provider-shaped error, turned into a user message by fromProviderError like any wallet error
      throw Object.assign(new Error(typeof reply.error.message === "string" ? reply.error.message : "RPC error"), { code: reply.error.code, data: reply.error.data });
    }
    if (!reply || typeof reply !== "object" || !("result" in reply)) throw new AccessLayerError("DISCONNECTED", READ_FAILED_MESSAGE);
    return reply.result;
  }

  #ended(): void {
    if (this.#endAnnounced) return;
    this.#endAnnounced = true;
    for (const listener of this.#wrapped.get("accountsChanged")?.values() ?? []) listener([]);
    for (const listener of [...this.#disconnectListeners]) listener();
  }
}
