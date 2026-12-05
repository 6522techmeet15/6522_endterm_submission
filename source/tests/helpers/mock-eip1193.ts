import { AbiCoder, Interface } from "ethers";
import type { Eip1193Provider } from "../../packages/adapters/wallets/browser/eip1193-wallet.js";

/** MetaMask's EIP-7702 batch encoding, written out again here so tests do not reuse the code under test. */
const ERC7821 = new Interface(["function execute(bytes32 mode, bytes executionData) payable"]);
const MOCK_DELEGATOR = "0x63c0c19a282a1b52b07dd5a65b58948a07dae32b";

/**
 * Test-only in-memory EIP-1193 provider. Simulates wallet behaviour (accounts, chain, balances,
 * confirmation outcome, receipts, events). Holds no keys and produces no real signatures.
 */
export interface MockProviderOptions {
  account?: string | null;
  chainId?: number;
  balances?: Record<string, bigint>;
  gasPrice?: bigint;
  gasEstimate?: bigint;
}

type WalletBehaviour = "approve" | "reject" | "error" | "tamper";

export class MockEip1193Provider implements Eip1193Provider {
  account: string | null;
  chainId: number;
  balances: Map<string, bigint>;
  gasPrice: bigint;
  gasEstimate: bigint;
  estimateFails = false;
  walletBehaviour: WalletBehaviour = "approve";
  receiptStatus: "success" | "reverted" | "pending" = "success";
  /** Nonce the next sent transaction uses (a wallet with stale state uses one that is too high). */
  sendNonce: bigint | null = null;
  /** What eth_getTransactionCount reports for the account. */
  accountNonce = 0n;
  receiptFails = false;
  /** Every eth_sendTransaction request the "wallet" received. */
  readonly sent: Record<string, string>[] = [];
  readonly calls: string[] = [];
  /** Fake contracts for `eth_call`, keyed by lowercase address. Unknown addresses return "0x" like an account without code. */
  readonly contracts = new Map<string, (data: string) => string>();
  /** Account code by lowercase address for eth_getCode. Fake contracts default to "0x6000". */
  readonly code = new Map<string, string>();
  blockNumber = 100n;
  /** Timestamp of the latest block for eth_getBlockByNumber; defaults to the host clock. */
  blockTimestamp: bigint | undefined;
  /** EIP-1559 base fee reported in the latest block; omitted when undefined (a pre-1559 chain). */
  baseFeePerGas: bigint | undefined;
  /** Base fees eth_feeHistory returns, oldest first then the next block's; unset = method not supported. */
  feeHistory: bigint[] | undefined;
  /** Median tips eth_feeHistory returns per block; unset = none reported. */
  feeTips: bigint[] | undefined;
  /** Logs returned by eth_getLogs (filtered by address, topics and block range like a node). */
  readonly logs: { address: string; topics: string[]; data: string; blockNumber: bigint; transactionHash?: string }[] = [];
  /** Makes eth_getLogs fail, like a node that rejects the query. */
  logsFail = false;
  /** Blocks eth_getBlockByNumber returns by number (time and transactions); others get the latest block's answer. */
  readonly blocks = new Map<bigint, { timestamp: bigint; transactions?: { hash: string; from: string; to: string | null; value: bigint }[] }>();
  /** Balance changes by lowercase address: [block, balance from that block on]. Read by eth_getBalance at a block number. */
  readonly balanceHistory = new Map<string, [bigint, bigint][]>();
  /** Blocks below this have no state left (a pruning node). */
  prunedBefore: bigint | undefined;
  /** Hashes eth_getTransactionReceipt reports as reverted, though the wallet never sent them. */
  readonly revertedHashes = new Set<string>();
  readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly #txs = new Map<string, Record<string, string>>();
  /** Optional hook run inside eth_sendTransaction before the wallet "decides" (e.g. to simulate a slow popup). */
  beforeSend?: () => Promise<void>;
  /**
   * EIP-5792. `null`: the wallet has no atomic batching (wallet_getCapabilities lists nothing).
   * `ready`: the first batch upgrades the account (type 4 transaction), after which it is `supported`.
   */
  atomicStatus: "supported" | "ready" | null = null;
  /** What the "wallet" does with wallet_sendCalls. */
  batchBehaviour: "approve" | "reject" | "tamper" | "extra_call" | "foreign_delegate" | "not_sent" | "pending" = "approve";
  /** An EIP-5792 error code wallet_sendCalls throws instead (5700, 5740, 5750, ...). */
  sendCallsErrorCode: number | null = null;
  /** Every wallet_sendCalls request the "wallet" received. */
  readonly sentBatches: Record<string, unknown>[] = [];
  readonly #batches = new Map<string, { status: number; hash: string | null }>();

  constructor(options: MockProviderOptions = {}) {
    this.account = options.account === undefined ? "0x0000000000000000000000000000000000000a11" : options.account;
    this.chainId = options.chainId ?? 31337;
    this.balances = new Map(Object.entries(options.balances ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    this.gasPrice = options.gasPrice ?? 1_000_000_000n;
    this.gasEstimate = options.gasEstimate ?? 21_000n;
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event)!.add(listener);
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): void {
    this.#listeners.get(event)?.delete(listener);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const l of this.#listeners.get(event) ?? []) l(...args);
  }

  switchAccount(account: string | null): void {
    this.account = account;
    this.emit("accountsChanged", account ? [account] : []);
  }

  switchChain(chainId: number): void {
    this.chainId = chainId;
    this.emit("chainChanged", `0x${chainId.toString(16)}`);
  }

  async request({ method, params }: { method: string; params?: readonly unknown[] }): Promise<unknown> {
    this.calls.push(method);
    const hex = (n: bigint) => `0x${n.toString(16)}`;
    switch (method) {
      case "eth_requestAccounts":
      case "eth_accounts":
        return this.account ? [this.account] : [];
      case "eth_chainId":
        return hex(BigInt(this.chainId));
      case "eth_getBalance": {
        const at = String(params?.[1] ?? "latest");
        const history = this.balanceHistory.get(String(params?.[0]).toLowerCase());
        if (history && /^0x[0-9a-f]+$/i.test(at)) {
          if (this.prunedBefore !== undefined && BigInt(at) < this.prunedBefore) throw { code: 4444, message: "pruned history unavailable" };
          const n = BigInt(at);
          // The balance after the last change at or before block n.
          return hex([...history].filter(([b]) => b <= n).sort(([a], [b]) => (a < b ? -1 : 1)).at(-1)?.[1] ?? 0n);
        }
        return hex(this.balances.get(String(params?.[0]).toLowerCase()) ?? 0n);
      }
      case "eth_gasPrice":
        return hex(this.gasPrice);
      case "eth_feeHistory": {
        if (!this.feeHistory) throw { code: -32601, message: "the method eth_feeHistory does not exist" };
        return {
          oldestBlock: hex(this.blockNumber),
          baseFeePerGas: this.feeHistory.map(hex),
          reward: (this.feeTips ?? []).map((t) => [hex(t)]),
        };
      }
      case "eth_estimateGas":
        if (this.estimateFails) throw { code: -32000, message: "execution reverted" };
        return hex(this.gasEstimate);
      case "eth_getCode": {
        const address = String(params?.[0]).toLowerCase();
        return this.code.get(address) ?? (this.contracts.has(address) ? "0x6000" : "0x");
      }
      case "eth_blockNumber":
        return hex(this.blockNumber);
      case "eth_getBlockByNumber": {
        const tag = String(params?.[0]);
        const known = /^0x[0-9a-f]+$/i.test(tag) ? this.blocks.get(BigInt(tag)) : undefined;
        if (known)
          return {
            number: tag,
            timestamp: hex(known.timestamp),
            transactions: params?.[1] ? (known.transactions ?? []).map((t) => ({ hash: t.hash, from: t.from, to: t.to, value: hex(t.value) })) : (known.transactions ?? []).map((t) => t.hash),
          };
        return {
          number: hex(this.blockNumber),
          timestamp: hex(this.blockTimestamp ?? BigInt(Math.floor(Date.now() / 1000))),
          ...(this.baseFeePerGas !== undefined ? { baseFeePerGas: hex(this.baseFeePerGas) } : {}),
        };
      }
      case "eth_getLogs": {
        if (this.logsFail) throw { code: -32005, message: "query returned more than 10000 results" };
        const f = (params?.[0] ?? {}) as { address?: string; topics?: (string | null)[]; fromBlock?: string; toBlock?: string };
        const from = BigInt(f.fromBlock ?? "0x0");
        const to = BigInt(f.toBlock ?? hex(this.blockNumber));
        return this.logs
          .filter((l) => l.address.toLowerCase() === String(f.address).toLowerCase())
          .filter((l) => l.blockNumber >= from && l.blockNumber <= to)
          .filter((l) => (f.topics ?? []).every((t, i) => t === null || l.topics[i]?.toLowerCase() === t.toLowerCase()))
          .map((l) => ({
            address: l.address,
            topics: l.topics,
            data: l.data,
            blockNumber: hex(l.blockNumber),
            ...(l.transactionHash !== undefined ? { transactionHash: l.transactionHash } : {}),
          }));
      }
      case "eth_call": {
        const call = (params?.[0] ?? {}) as { to?: string; data?: string };
        const contract = this.contracts.get(String(call.to).toLowerCase());
        if (!contract) return "0x";
        try {
          return contract(String(call.data ?? "0x"));
        } catch {
          throw { code: 3, message: "execution reverted" };
        }
      }
      case "eth_sendTransaction": {
        const tx = { ...(params?.[0] as Record<string, string>) };
        this.sent.push(tx);
        if (this.beforeSend) await this.beforeSend();
        if (this.walletBehaviour === "reject") throw { code: 4001, message: "User rejected the request." };
        if (this.walletBehaviour === "error") throw { code: -32603, message: "Internal JSON-RPC error." };
        const hash = `0x${(this.sent.length).toString(16).padStart(64, "0")}`;
        tx.nonce = `0x${(this.sendNonce ?? this.accountNonce).toString(16)}`;
        const broadcast = this.walletBehaviour === "tamper" ? { ...tx, to: "0x000000000000000000000000000000000000dead" } : tx;
        this.#txs.set(hash, broadcast);
        return hash;
      }
      case "eth_getTransactionByHash": {
        const tx = this.#txs.get(String(params?.[0]));
        if (!tx) return null;
        return {
          hash: params?.[0], from: tx.from, to: tx.to, value: tx.value, input: tx.data ?? "0x", chainId: tx.chainId, gas: tx.gas ?? "0x5208",
          nonce: tx.nonce, blockNumber: this.receiptStatus === "pending" ? null : "0x2",
          ...(tx.type ? { type: tx.type } : {}),
          ...(tx.authorization ? { authorizationList: [{ address: tx.authorization, chainId: tx.chainId, nonce: "0x1" }] } : {}),
        };
      }
      case "wallet_getCapabilities": {
        const chain = hex(BigInt(this.chainId));
        return this.atomicStatus ? { [chain]: { atomic: { status: this.atomicStatus } } } : {};
      }
      case "wallet_sendCalls": {
        const req = (params?.[0] ?? {}) as { version?: string; from?: string; chainId?: string; atomicRequired?: boolean; calls?: { to: string; value?: string; data?: string }[] };
        this.sentBatches.push(req as Record<string, unknown>);
        if (this.sendCallsErrorCode !== null) throw { code: this.sendCallsErrorCode, message: "batch refused" };
        if (!this.atomicStatus) throw { code: 5700, message: "Missing capability atomic" };
        const calls = req.calls ?? [];
        // MetaMask's own parameter rules (seen on Sepolia): lower-case hex data, never "0x".
        if (req.version !== "2.0.0" || calls.some((c) => c.data !== undefined && !/^0x[0-9a-f]+$/.test(c.data))) throw { code: -32602, message: "Invalid params" };
        if (calls.length > 10) throw { code: 5740, message: "Batch size cannot exceed 10" };
        if (this.batchBehaviour === "reject") throw { code: 4001, message: "User rejected the request." };
        const id = `0x${(this.#batches.size + 1).toString(16).padStart(32, "0")}`;
        if (this.batchBehaviour === "pending" || this.batchBehaviour === "not_sent") {
          this.#batches.set(id, { status: this.batchBehaviour === "pending" ? 100 : 400, hash: null });
          return { id };
        }
        let entries = calls.map((c) => [c.to, BigInt(c.value ?? "0x0"), c.data ?? "0x"] as [string, bigint, string]);
        if (this.batchBehaviour === "tamper") entries = entries.map((e, i) => (i === 0 ? [e[0], e[1] + 1n, e[2]] : e));
        if (this.batchBehaviour === "extra_call") entries = [...entries, ["0x000000000000000000000000000000000000dead", 1n, "0x"]];
        const executionData = AbiCoder.defaultAbiCoder().encode(["tuple(address,uint256,bytes)[]"], [entries]);
        const input = ERC7821.encodeFunctionData("execute", [`0x01${"0".repeat(62)}`, executionData]);
        const upgrade = this.atomicStatus === "ready" || this.batchBehaviour === "foreign_delegate";
        const hash = `0x${(this.sent.length + this.#txs.size + 1).toString(16).padStart(62, "0")}bb`;
        this.#txs.set(hash, {
          from: String(req.from), to: String(req.from), value: "0x0", data: input, chainId: String(req.chainId), gas: "0x30000",
          nonce: `0x${this.accountNonce.toString(16)}`,
          ...(upgrade ? { type: "0x4", authorization: this.batchBehaviour === "foreign_delegate" ? "0x000000000000000000000000000000000000beef" : MOCK_DELEGATOR } : { type: "0x2" }),
        });
        if (this.atomicStatus === "ready") {
          this.atomicStatus = "supported";
          this.code.set(String(req.from).toLowerCase(), `0xef0100${MOCK_DELEGATOR.slice(2)}`);
        }
        this.#batches.set(id, { status: 200, hash });
        return { id };
      }
      case "wallet_getCallsStatus": {
        const batch = this.#batches.get(String(params?.[0]));
        if (!batch) throw { code: 5730, message: "Unknown bundle id" };
        const reverted = this.receiptStatus === "reverted";
        const status = batch.status === 200 && reverted ? 500 : batch.status;
        return {
          version: "2.0.0", id: params?.[0], chainId: hex(BigInt(this.chainId)), atomic: true, status,
          receipts: batch.hash ? [{ transactionHash: batch.hash, status: reverted ? "0x0" : "0x1", blockNumber: "0x2", gasUsed: "0x14241", logs: [] }] : [],
        };
      }
      case "eth_getTransactionCount":
        return `0x${this.accountNonce.toString(16)}`;
      case "eth_getTransactionReceipt": {
        if (this.receiptFails) throw { code: -32000, message: "header not found" };
        const hash = String(params?.[0]);
        if (this.revertedHashes.has(hash)) return { transactionHash: hash, status: "0x0", blockNumber: "0x2", gasUsed: "0x5208" };
        if (!this.#txs.has(hash) || this.receiptStatus === "pending") return null;
        return { transactionHash: hash, status: this.receiptStatus === "success" ? "0x1" : "0x0", blockNumber: "0x2", gasUsed: "0x5208" };
      }
      default:
        throw { code: 4200, message: `Unsupported method ${method}` };
    }
  }
}
