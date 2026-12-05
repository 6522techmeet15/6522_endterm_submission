import { getAddress } from "ethers";
import { AccessLayerError, fromProviderError } from "../../../shared/errors/errors.js";
import { normalizeCallsRequest, normalizeTransactionRequest, normalizeTypedData } from "./request-format.js";
import type {
  Address,
  AtomicBatchSupport,
  BatchCall,
  BlockInfo,
  CallsStatus,
  Hex,
  LogEntry,
  LogFilter,
  ObservedTransaction,
  TransactionReceiptInfo,
  TransactionWallet,
  UnsignedTransaction,
  WalletCapabilities,
} from "../../../core/wallet/types.js";

/** Minimal EIP-1193 provider shape (MetaMask's `window.ethereum`, or a JSON-RPC transport). */
export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

const toQuantity = (n: bigint): Hex => `0x${n.toString(16)}`;

/**
 * The priority fee MetaMask offered and paid on Sepolia (2026-11-17), used as the expected tip when no
 * other is given. The demo page passes ethps.toml wallet.priority_fee_gwei (the same 1.5 gwei).
 */
export const WALLET_PRIORITY_FEE_WEI = 1_500_000_000n;

/** MetaMask or its network sent something that is not what the standard says. */
const unreadable = (what: string) =>
  new AccessLayerError(
    "RPC_ERROR",
    `Your wallet returned ${what} that ETHPS could not read. Try again; if it keeps happening, check the network selected in your wallet.`,
  );

function parseQuantity(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw unreadable(`a ${field}`);
  }
  return BigInt(value);
}

function parseAddress(value: unknown): Address {
  if (typeof value !== "string") throw unreadable("an address");
  try {
    return getAddress(value) as Address;
  } catch {
    throw unreadable("an address");
  }
}

function parseData(value: unknown, field: string): Hex {
  if (typeof value !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(value)) {
    throw unreadable(field);
  }
  return value.toLowerCase() as Hex;
}

function parseHash(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw unreadable("a transaction hash");
  }
  return value.toLowerCase() as Hex;
}

/** Converts an approved unsigned transaction to `eth_sendTransaction` / `eth_estimateGas` params. */
export function toRpcTransaction(tx: UnsignedTransaction, includeGas: boolean): Record<string, string> {
  const params: Record<string, string> = {
    from: tx.from,
    to: tx.to,
    value: toQuantity(tx.value),
    data: tx.data,
    chainId: toQuantity(BigInt(tx.chainId)),
  };
  if (includeGas && tx.gasLimit !== undefined) params.gas = toQuantity(tx.gasLimit);
  return params;
}

/**
 * One `wallet_sendCalls` call. MetaMask accepts only lower-case hex and refuses `data: "0x"`
 * (seen on Sepolia, 2026-11-17), so a plain ETH send leaves `data` out.
 */
export function toRpcCall(call: BatchCall): Record<string, string> {
  const data = call.data.toLowerCase();
  return {
    to: call.to.toLowerCase(),
    value: toQuantity(call.value),
    ...(data !== "0x" ? { data } : {}),
  };
}

/** EIP-5792 status codes by their first digit (1xx pending, 2xx confirmed, 4xx/5xx/6xx failures). */
function callsStatusName(code: number): CallsStatus["status"] {
  if (!Number.isInteger(code)) return "unknown";
  if (code >= 100 && code < 200) return "pending";
  if (code >= 200 && code < 300) return "confirmed";
  if (code >= 400 && code < 500) return "not_sent";
  if (code >= 500 && code < 600) return "reverted";
  if (code >= 600 && code < 700) return "partly_reverted";
  return "unknown";
}

/**
 * What to tell the user when the connected wallet answers that it does not offer a method (EIP-1193
 * 4200, JSON-RPC -32601): what could not be done, that nothing happened, and what to do instead.
 */
export const UNSUPPORTED_REMEDY: Readonly<Record<string, string>> = {
  eth_sendTransaction:
    "Your wallet does not send transactions for this page, so nothing was sent. Unlock it and allow this site, or choose another wallet with Connect wallet (top right).",
  eth_signTypedData_v4:
    "Your wallet cannot sign orders (EIP-712 typed data), which limit orders need, so nothing was signed. Use a swap instead, or choose a wallet that can sign them (MetaMask, Rabby or Coinbase Wallet do) with Connect wallet (top right).",
  wallet_sendCalls:
    "Your wallet cannot send several calls in one transaction (EIP-5792), so nothing was sent. Send them one at a time from their own cards, or choose a wallet that can with Connect wallet (top right).",
  wallet_getCallsStatus:
    "Your wallet cannot report on calls sent together (EIP-5792), so the app cannot follow them. Check your wallet's activity list.",
  wallet_watchAsset: "Your wallet cannot add tokens from a page (EIP-747), so nothing was added. Add the token in your wallet by its address instead.",
  wallet_addEthereumChain: "Your wallet cannot add networks from a page, so nothing was changed. Add the app's network in your wallet's network list, then try again.",
  wallet_revokePermissions: "Your wallet cannot be disconnected from this page. Remove this site in your wallet's list of connected sites instead.",
};

/**
 * Generic EIP-1193 wallet adapter. Works with MetaMask and any compliant injected provider.
 * It does not interpret AI instructions or decide what a request means.
 */
export class Eip1193Wallet implements TransactionWallet {
  readonly id: string;
  readonly #provider: Eip1193Provider;
  readonly #notes: readonly string[];
  readonly #priorityFeeWei: bigint;

  constructor(provider: Eip1193Provider, options: { id?: string; notes?: readonly string[]; priorityFeeWei?: bigint } = {}) {
    this.#provider = provider;
    this.id = options.id ?? "eip1193";
    this.#notes = options.notes ?? [];
    const tip = options.priorityFeeWei ?? WALLET_PRIORITY_FEE_WEI;
    if (tip < 0n) throw new AccessLayerError("INVALID_ARGUMENTS", "The expected priority fee must be 0 or more. Fix wallet.priority_fee_gwei in ethps.toml, then reload.");
    this.#priorityFeeWei = tip;
  }

  capabilities(): WalletCapabilities {
    return {
      custody: "user-controlled",
      userConfirmation: "per-transaction",
      supportsRawTransactions: false,
      supportedChainIds: [],
      notes: ["Signing and broadcasting happen inside the wallet after its own confirmation.", ...this.#notes],
    };
  }

  async #request(method: string, params?: readonly unknown[]): Promise<unknown> {
    try {
      return await this.#provider.request(params ? { method, params } : { method });
    } catch (err) {
      const e = fromProviderError(err);
      const unsupported = e.code === "UNSUPPORTED_METHOD" ? UNSUPPORTED_REMEDY[method] : undefined;
      throw unsupported ? new AccessLayerError("UNSUPPORTED_METHOD", unsupported) : e;
    }
  }

  async connect(): Promise<Address> {
    const accounts = await this.#request("eth_requestAccounts");
    if (!Array.isArray(accounts) || accounts.length === 0) {
      throw new AccessLayerError("WALLET_NOT_CONNECTED", "Your wallet did not share an account with this page. Unlock your wallet and allow this page to see your account, then try again.");
    }
    return parseAddress(accounts[0]);
  }

  /**
   * Asks the wallet to drop this site's access to the user's accounts (`wallet_revokePermissions`,
   * EIP-2255; MetaMask supports it). Afterwards `eth_accounts` is empty until the user connects again.
   * Throws UNSUPPORTED_METHOD when the wallet has no such method: the user then disconnects in the wallet.
   */
  async disconnect(): Promise<void> {
    await this.#request("wallet_revokePermissions", [{ eth_accounts: {} }]);
  }

  async getAccount(): Promise<Address | null> {
    const accounts = await this.#request("eth_accounts");
    if (!Array.isArray(accounts) || accounts.length === 0) return null;
    return parseAddress(accounts[0]);
  }

  async getChainId(): Promise<number> {
    return Number(parseQuantity(await this.#request("eth_chainId"), "chain ID"));
  }

  async getBalance(address: Address): Promise<bigint> {
    return parseQuantity(await this.#request("eth_getBalance", [address, "latest"]), "balance");
  }

  async getBalanceAt(address: Address, blockNumber: bigint): Promise<bigint> {
    return parseQuantity(await this.#request("eth_getBalance", [address, toQuantity(blockNumber)]), "balance");
  }

  async estimateGas(tx: UnsignedTransaction): Promise<bigint> {
    const params = toRpcTransaction(tx, false);
    delete params.chainId; // some nodes reject chainId in call objects
    return parseQuantity(await this.#request("eth_estimateGas", [params]), "gas estimate");
  }

  /**
   * The price per gas the wallet is likely to pay, for fee estimates and balance checks. Not just
   * `eth_gasPrice`: on Sepolia (2026-11-17) that was about 100 wei while MetaMask paid the base fee
   * plus a 1.5 gwei priority fee, so fees looked 10,000 times too small. Uses the latest block's
   * base fee plus that tip when it is higher.
   */
  async getGasPrice(): Promise<bigint> {
    const price = parseQuantity(await this.#request("eth_gasPrice"), "gas price");
    let baseFee: bigint;
    try {
      const block = await this.#provider.request({ method: "eth_getBlockByNumber", params: ["latest", false] });
      baseFee = parseQuantity((block as { baseFeePerGas?: unknown } | null)?.baseFeePerGas, "base fee");
    } catch {
      return price; // a chain without EIP-1559 base fees: its gas price is what is paid
    }
    const likely = baseFee + this.#priorityFeeWei;
    return likely > price ? likely : price;
  }

  async getFeeHistory(blocks: number): Promise<{ readonly baseFees: readonly bigint[]; readonly tips: readonly bigint[] }> {
    const count = Math.max(1, Math.min(1024, Math.floor(blocks)));
    // The 50th percentile: each block's median tip, what a payment that is not in a hurry pays.
    const raw = (await this.#request("eth_feeHistory", [`0x${count.toString(16)}`, "latest", [50]])) as { baseFeePerGas?: unknown; reward?: unknown } | null;
    const fees = raw?.baseFeePerGas;
    if (!Array.isArray(fees)) throw unreadable("no base fees in the fee history");
    const rewards = Array.isArray(raw?.reward) ? raw.reward : [];
    const tips = rewards.flatMap((r) => (Array.isArray(r) && r[0] !== undefined ? [parseQuantity(r[0], "tip")] : []));
    return { baseFees: fees.map((f) => parseQuantity(f, "base fee")), tips };
  }

  async call(request: { readonly to: Address; readonly data: Hex }): Promise<Hex> {
    return parseData(await this.#request("eth_call", [{ to: request.to, data: request.data }, "latest"]), "call data");
  }

  async getCode(address: Address): Promise<Hex> {
    return parseData(await this.#request("eth_getCode", [address, "latest"]), "account code");
  }

  async getBlockNumber(): Promise<bigint> {
    return parseQuantity(await this.#request("eth_blockNumber"), "block number");
  }

  async getLatestBlockTimestamp(): Promise<bigint> {
    const block = await this.#request("eth_getBlockByNumber", ["latest", false]);
    if (typeof block !== "object" || block === null) throw unreadable("no latest block");
    return parseQuantity((block as { timestamp?: unknown }).timestamp, "block timestamp");
  }

  async getLogs(filter: LogFilter): Promise<readonly LogEntry[]> {
    const raw = await this.#request("eth_getLogs", [
      {
        address: filter.address,
        topics: filter.topics,
        fromBlock: toQuantity(filter.fromBlock),
        toBlock: toQuantity(filter.toBlock),
      },
    ]);
    if (!Array.isArray(raw)) throw unreadable("event logs");
    return raw.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) throw unreadable("an event log");
      const log = entry as Record<string, unknown>;
      if (!Array.isArray(log.topics) || log.topics.some((t) => typeof t !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(t))) {
        throw unreadable("event log topics");
      }
      return {
        address: parseAddress(log.address),
        topics: (log.topics as string[]).map((t) => t.toLowerCase() as Hex),
        data: parseData(log.data, "log data"),
        blockNumber: parseQuantity(log.blockNumber, "log block number"),
        ...(typeof log.transactionHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(log.transactionHash)
          ? { transactionHash: log.transactionHash.toLowerCase() as Hex }
          : {}),
      };
    });
  }

  async getBlock(blockNumber: bigint, withTransactions: boolean): Promise<BlockInfo> {
    const raw = await this.#request("eth_getBlockByNumber", [toQuantity(blockNumber), withTransactions]);
    if (typeof raw !== "object" || raw === null) throw unreadable("a block");
    const block = raw as { timestamp?: unknown; transactions?: unknown };
    const txs = withTransactions && Array.isArray(block.transactions) ? block.transactions : [];
    return {
      number: blockNumber,
      timestamp: parseQuantity(block.timestamp, "block timestamp"),
      transactions: txs.map((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) throw unreadable("a block transaction");
        const tx = entry as Record<string, unknown>;
        return { hash: parseHash(tx.hash), from: parseAddress(tx.from), to: tx.to == null ? null : parseAddress(tx.to), value: parseQuantity(tx.value, "transaction value") };
      }),
    };
  }

  async sendTransaction(tx: UnsignedTransaction): Promise<Hex> {
    return parseHash(await this.#request("eth_sendTransaction", [normalizeTransactionRequest(toRpcTransaction(tx, true))]));
  }

  async getTransactionReceipt(hash: Hex): Promise<TransactionReceiptInfo | null> {
    const r = await this.#request("eth_getTransactionReceipt", [hash]);
    if (r === null || r === undefined) return null;
    if (typeof r !== "object") throw unreadable("a transaction receipt");
    const receipt = r as Record<string, unknown>;
    const status = parseQuantity(receipt.status, "receipt status");
    return {
      transactionHash: parseHash(receipt.transactionHash),
      status: status === 1n ? "success" : "reverted",
      blockNumber: parseQuantity(receipt.blockNumber, "block number"),
      gasUsed: parseQuantity(receipt.gasUsed, "gas used"),
    };
  }

  async getTransaction(hash: Hex): Promise<ObservedTransaction | null> {
    const t = await this.#request("eth_getTransactionByHash", [hash]);
    if (t === null || t === undefined) return null;
    if (typeof t !== "object") throw unreadable("a transaction");
    const tx = t as Record<string, unknown>;
    const input = typeof tx.input === "string" ? tx.input : "0x";
    return {
      hash: parseHash(tx.hash),
      from: parseAddress(tx.from),
      to: tx.to === null || tx.to === undefined ? null : parseAddress(tx.to),
      value: parseQuantity(tx.value, "value"),
      data: input.toLowerCase() as Hex,
      chainId: tx.chainId === undefined || tx.chainId === null ? null : Number(parseQuantity(tx.chainId, "chain ID")),
      gasLimit: parseQuantity(tx.gas, "gas"),
      ...(tx.nonce !== undefined && tx.nonce !== null ? { nonce: parseQuantity(tx.nonce, "nonce") } : {}),
      ...(tx.blockNumber !== undefined ? { blockNumber: tx.blockNumber === null ? null : parseQuantity(tx.blockNumber, "block number") } : {}),
      ...(tx.type !== undefined && tx.type !== null ? { type: Number(parseQuantity(tx.type, "transaction type")) } : {}),
      ...(Array.isArray(tx.authorizationList)
        ? {
            authorizationList: tx.authorizationList.map((a: unknown) => {
              if (typeof a !== "object" || a === null) throw unreadable("an authorization");
              return parseAddress((a as { address?: unknown }).address);
            }),
          }
        : {}),
    };
  }

  async getAtomicBatchSupport(account: Address, chainId: number): Promise<AtomicBatchSupport> {
    const chain = toQuantity(BigInt(chainId));
    try {
      const caps = await this.#provider.request({ method: "wallet_getCapabilities", params: [account, [chain]] });
      if (typeof caps !== "object" || caps === null) return "none";
      const entry = (caps as Record<string, unknown>)[chain];
      const atomic = typeof entry === "object" && entry !== null ? (entry as { atomic?: unknown }).atomic : undefined;
      const status = typeof atomic === "object" && atomic !== null ? (atomic as { status?: unknown }).status : undefined;
      return status === "supported" || status === "ready" ? status : "none";
    } catch {
      // A wallet without EIP-5792, or one that refuses the question, sends one transaction at a time.
      return "none";
    }
  }

  async sendCalls(request: { readonly from: Address; readonly chainId: number; readonly calls: readonly BatchCall[] }): Promise<string> {
    const result = await this.#request("wallet_sendCalls", [
      normalizeCallsRequest({
        version: "2.0.0",
        from: request.from.toLowerCase(),
        chainId: toQuantity(BigInt(request.chainId)),
        atomicRequired: true,
        calls: request.calls.map(toRpcCall),
      }),
    ]);
    const id = typeof result === "object" && result !== null ? (result as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !/^[\x21-\x7e]{1,8194}$/.test(id)) throw unreadable("a batch id");
    return id;
  }

  async getCallsStatus(id: string): Promise<CallsStatus> {
    const raw = await this.#request("wallet_getCallsStatus", [id]);
    if (typeof raw !== "object" || raw === null) throw unreadable("a batch status");
    const s = raw as Record<string, unknown>;
    const code = typeof s.status === "number" ? s.status : Number.NaN;
    const receipts = Array.isArray(s.receipts) ? s.receipts : [];
    return {
      status: callsStatusName(code),
      atomic: typeof s.atomic === "boolean" ? s.atomic : null,
      transactionHashes: receipts.map((r: unknown) => parseHash(typeof r === "object" && r !== null ? (r as { transactionHash?: unknown }).transactionHash : undefined)),
    };
  }

  async signTypedData(request: { readonly from: Address; readonly typedData: unknown }): Promise<Hex> {
    // Wallets take the typed data as a JSON string and show every field in their signature window.
    // Checked against the wallet's own chain, so it never signs an order for another one.
    const typedData = normalizeTypedData(request.typedData, await this.getChainId());
    const result = await this.#request("eth_signTypedData_v4", [request.from.toLowerCase(), typedData]);
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(result)) throw unreadable("a signature");
    return result.toLowerCase() as Hex;
  }

  async getTransactionCount(address: Address): Promise<bigint> {
    return parseQuantity(await this.#request("eth_getTransactionCount", [address, "latest"]), "transaction count");
  }

  /** User-triggered network switch (not an agent tool). */
  async switchChain(chainId: number, addParams?: { chainName: string; rpcUrl: string; currencySymbol: string }): Promise<void> {
    try {
      await this.#provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: toQuantity(BigInt(chainId)) }] });
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code: unknown }).code : undefined;
      if (code === 4902 && (!addParams || !addParams.rpcUrl)) {
        throw new AccessLayerError(
          "WRONG_NETWORK",
          `Your wallet does not have the ${addParams?.chainName ?? "app's"} network. Pick or add it in your wallet's network list (test networks may be hidden: in MetaMask, turn on Show test networks), then press Switch network again.`,
        );
      }
      if (code === 4001) throw fromProviderError(err);
      if (code !== 4902 || !addParams) {
        // The wallet's own answer goes to the developer console only, never onto the page.
        console.warn("[ETHPS] wallet_switchEthereumChain failed", { code, message: err instanceof Error ? err.message : String(err) });
        const name = addParams?.chainName ?? "the app's network";
        throw new AccessLayerError(
          "WRONG_NETWORK",
          `Your wallet did not switch to ${name}${typeof code === "number" ? ` (wallet error ${code})` : ""}. Switch it by hand in your wallet's network list and pick ${name} (test networks may be hidden: in MetaMask, turn on Show test networks).`,
        );
      }
      await this.#request("wallet_addEthereumChain", [
        {
          chainId: toQuantity(BigInt(chainId)),
          chainName: addParams.chainName,
          rpcUrls: [addParams.rpcUrl],
          nativeCurrency: { name: "Ether", symbol: addParams.currencySymbol, decimals: 18 },
        },
      ]);
    }
  }

  onAccountsChanged(listener: (account: Address | null) => void): () => void {
    const handler = (...args: unknown[]) => {
      const accounts = args[0];
      if (!Array.isArray(accounts) || accounts.length === 0) return listener(null);
      try {
        listener(parseAddress(accounts[0]));
      } catch {
        listener(null);
      }
    };
    this.#provider.on?.("accountsChanged", handler);
    return () => void this.#provider.removeListener?.("accountsChanged", handler);
  }

  onChainChanged(listener: (chainId: number) => void): () => void {
    const handler = (...args: unknown[]) => {
      const value = args[0];
      listener(typeof value === "string" ? Number.parseInt(value, 16) : Number.NaN);
    };
    this.#provider.on?.("chainChanged", handler);
    return () => void this.#provider.removeListener?.("chainChanged", handler);
  }
}
