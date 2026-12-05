export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export interface UnsignedTransaction {
  readonly chainId: number;
  readonly from: Address;
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  /** Gas limit bound into the approval digest. Fee fields are chosen by the user in the wallet. */
  readonly gasLimit?: bigint;
}

export interface WalletCapabilities {
  readonly custody: "user-controlled" | "remote-custody" | "unknown";
  readonly userConfirmation: "per-transaction" | "policy-gated" | "none" | "unknown";
  readonly supportsRawTransactions: boolean;
  readonly supportedChainIds: readonly number[];
  readonly notes: readonly string[];
}

/**
 * Raw-signing wallet (returns a signed payload). Suitable for mock/hardware signers.
 * Browser wallets such as MetaMask do not sign without broadcasting; use `TransactionWallet`.
 */
export interface WalletAdapter {
  readonly id: string;
  capabilities(): WalletCapabilities;
  getAddress(): Promise<Address>;
  signTransaction(tx: UnsignedTransaction, approvedDigest: string): Promise<Hex>;
}

export interface TransactionReceiptInfo {
  readonly transactionHash: Hex;
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  readonly gasUsed: bigint;
}

/** Transaction fields as observed on chain, used to verify the wallet sent what was approved. */
export interface ObservedTransaction {
  readonly hash: Hex;
  readonly from: Address;
  readonly to: Address | null;
  readonly value: bigint;
  readonly data: Hex;
  readonly chainId: number | null;
  readonly gasLimit: bigint;
  /** The account's transaction number this transaction uses, when the provider reports it. */
  readonly nonce?: bigint;
  /** The block it was included in; null while it is still waiting. */
  readonly blockNumber?: bigint | null;
  /** EIP-2718 transaction type, when the provider reports it (4 = EIP-7702 set-code). */
  readonly type?: number;
  /** EIP-7702: the contract each authorization in the transaction points the account to. */
  readonly authorizationList?: readonly Address[];
}

/** One call of an EIP-5792 batch, exactly as the user approved it. */
export interface BatchCall {
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
}

/**
 * Whether the wallet can send an atomic (all-or-nothing) batch from this account on this chain
 * (EIP-5792 `atomic` capability). `ready`: the wallet will first ask the user to upgrade the
 * account (EIP-7702). `none`: send one transaction at a time.
 */
export type AtomicBatchSupport = "supported" | "ready" | "none";

/**
 * Which wallet the user connected, as the model and the cards may be told. `name` is fixed text
 * chosen by the app (a known wallet's name, or "your browser wallet" / "your phone wallet"), never
 * what a wallet calls itself: an extension's own name is untrusted and stays out of the chat.
 * `metaMask`: MetaMask in this browser, which alone offers MetaMask's permissions (ERC-7715) and
 * smart-account upgrade; true too while no wallet is chosen, so those tools then say "connect".
 */
export interface WalletIdentity {
  readonly kind: "browser" | "phone" | "none";
  readonly name: string;
  readonly metaMask: boolean;
}

export const METAMASK_IDENTITY: WalletIdentity = Object.freeze({ kind: "browser", name: "MetaMask", metaMask: true });

/** EIP-5792 `wallet_getCallsStatus`, reduced to what the app acts on. */
export interface CallsStatus {
  /** 100 pending, 200 confirmed, 400 not sent, 500 reverted, 600 partly reverted (EIP-5792). */
  readonly status: "pending" | "confirmed" | "not_sent" | "reverted" | "partly_reverted" | "unknown";
  readonly atomic: boolean | null;
  /** Hashes of the transactions that carried the batch, from the wallet (untrusted). */
  readonly transactionHashes: readonly Hex[];
}

export interface LogFilter {
  readonly address: Address;
  /** Topic filters by position; null matches anything. */
  readonly topics: readonly (Hex | null)[];
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
}

export interface LogEntry {
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly blockNumber: bigint;
  /** Hash of the transaction that emitted the log, when the node reports it. */
  readonly transactionHash?: Hex;
}

/** A block as `eth_getBlockByNumber` gives it: its time and, when asked for, its transactions' ETH movements. */
export interface BlockInfo {
  readonly number: bigint;
  /** Unix seconds. */
  readonly timestamp: bigint;
  /** Empty unless the block was read with its transactions. */
  readonly transactions: readonly { readonly hash: Hex; readonly from: Address; readonly to: Address | null; readonly value: bigint }[];
}

/**
 * Wallet that signs AND broadcasts after its own confirmation UI (EIP-1193 `eth_sendTransaction`).
 * Implementations never see private keys. Only the access-layer controller may call
 * `sendTransaction`; it is never exposed to agents.
 */
export interface TransactionWallet {
  readonly id: string;
  capabilities(): WalletCapabilities;
  /** Prompts the wallet for account access. Call only from a user gesture. */
  connect(): Promise<Address>;
  /** Currently selected account without prompting, or null when not connected. */
  getAccount(): Promise<Address | null>;
  getChainId(): Promise<number>;
  getBalance(address: Address): Promise<bigint>;
  /** Balance at a past block (`eth_getBalance` with a block number). Optional: a node that prunes old state refuses it. */
  getBalanceAt?(address: Address, blockNumber: bigint): Promise<bigint>;
  estimateGas(tx: UnsignedTransaction): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
  /**
   * `eth_feeHistory` for the last `blocks` blocks: base fees oldest first, then the next block's, and
   * each block's median priority fee (tip). Read-only; optional because not every network reports it.
   */
  getFeeHistory?(blocks: number): Promise<{ readonly baseFees: readonly bigint[]; readonly tips: readonly bigint[] }>;
  /** Read-only `eth_call` against the latest block. Never signs or sends anything. */
  call(request: { readonly to: Address; readonly data: Hex }): Promise<Hex>;
  /** Account code at the latest block ("0x" for a plain account; EIP-7702 delegations start with 0xef0100). */
  getCode(address: Address): Promise<Hex>;
  getBlockNumber(): Promise<bigint>;
  /** Timestamp (unix seconds) of the latest block: the clock on-chain deadlines are checked against. */
  getLatestBlockTimestamp(): Promise<bigint>;
  /** Read-only `eth_getLogs` for one contract. Log contents are untrusted contract output. */
  getLogs(filter: LogFilter): Promise<readonly LogEntry[]>;
  /** Read-only `eth_getBlockByNumber`, with the transactions when `withTransactions`. Optional. */
  getBlock?(blockNumber: bigint, withTransactions: boolean): Promise<BlockInfo>;
  /** Opens the wallet's confirmation UI; resolves with the hash after the user approves. */
  sendTransaction(tx: UnsignedTransaction): Promise<Hex>;
  getTransactionReceipt(hash: Hex): Promise<TransactionReceiptInfo | null>;
  getTransaction(hash: Hex): Promise<ObservedTransaction | null>;
  /** How many transactions the account has had included (the next expected nonce). Optional. */
  getTransactionCount?(address: Address): Promise<bigint>;
  /** EIP-5792 `wallet_getCapabilities`, atomic only. Never throws: anything unclear is `none`. */
  getAtomicBatchSupport?(account: Address, chainId: number): Promise<AtomicBatchSupport>;
  /**
   * EIP-5792 `wallet_sendCalls` with `atomicRequired: true`: the wallet shows its own confirmation
   * for all calls at once and sends them as one all-or-nothing transaction. Returns the batch id.
   * Only the access-layer controller may call it; it is never exposed to agents.
   */
  sendCalls?(request: { readonly from: Address; readonly chainId: number; readonly calls: readonly BatchCall[] }): Promise<string>;
  /** EIP-5792 `wallet_getCallsStatus`. */
  getCallsStatus?(id: string): Promise<CallsStatus>;
  /**
   * EIP-712 `eth_signTypedData_v4`: the wallet shows the typed data in its own signature window and
   * returns the 65-byte signature. Only the limit-order controller may call it, for an order or a
   * cancellation the user approved on its card; it is never exposed to agents.
   */
  signTypedData?(request: { readonly from: Address; readonly typedData: unknown }): Promise<Hex>;
  onAccountsChanged(listener: (account: Address | null) => void): () => void;
  onChainChanged(listener: (chainId: number) => void): () => void;
}
