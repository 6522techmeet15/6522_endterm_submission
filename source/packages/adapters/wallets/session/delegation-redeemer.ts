import {
  decodeDelegations,
  encodeDelegations,
  encodeExecutionCalldatas,
  hashDelegation,
  SIGNABLE_DELEGATION_TYPED_DATA,
  toDelegationStruct,
} from "@metamask/smart-accounts-kit/utils";
import {
  BaseError,
  bytesToHex,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  type PublicClient,
} from "viem";
import type { LocalAccount } from "viem";
import type { DecodedCaveat, DecodedDelegation, Grant } from "../../../core/permissions/grant.js";
import { delegationDesignator, type DelegationFrameworkConfig } from "../../../shared/config/delegation.js";
import type { Address, Hex } from "../../../core/wallet/types.js";
import { ANY_DELEGATE } from "../../../core/automations/claim-link.js";

/**
 * Sends an automatic payment: the session key calls DelegationManager.redeemDelegations with the
 * user's permission context and one execution. The DelegationManager and its enforcers decide
 * whether the payment fits the permission; this code only builds the call, simulates it first and
 * reports the result. It talks to the app's own RPC (never a bundler, paymaster or our server).
 *
 * The caller (the access controller) decides *whether* to pay automatically. This adapter never
 * decides on its own.
 */

export const DELEGATION_MANAGER_ABI = [
  {
    type: "function",
    name: "redeemDelegations",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_permissionContexts", type: "bytes[]" },
      { name: "_modes", type: "bytes32[]" },
      { name: "_executionCallDatas", type: "bytes[]" },
    ],
    outputs: [],
  },
  { type: "function", name: "disabledDelegations", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  {
    type: "function",
    name: "disableDelegation",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "_delegation",
        type: "tuple",
        components: [
          { name: "delegate", type: "address" },
          { name: "delegator", type: "address" },
          { name: "authority", type: "bytes32" },
          { name: "caveats", type: "tuple[]", components: [{ name: "enforcer", type: "address" }, { name: "terms", type: "bytes" }, { name: "args", type: "bytes" }] },
          { name: "salt", type: "uint256" },
          { name: "signature", type: "bytes" },
        ],
      },
    ],
    outputs: [],
  },
  { type: "error", name: "CannotUseADisabledDelegation", inputs: [] },
  { type: "error", name: "InvalidDelegate", inputs: [] },
  { type: "error", name: "InvalidDelegator", inputs: [] },
  { type: "error", name: "InvalidERC1271Signature", inputs: [] },
  { type: "error", name: "InvalidEOASignature", inputs: [] },
  { type: "error", name: "InvalidAuthority", inputs: [] },
  { type: "error", name: "EnforcedPause", inputs: [] },
  { type: "error", name: "BatchDataLengthMismatch", inputs: [] },
] as const;

/** LimitedCallsEnforcer's use count per delegation: a ticket's one payment was made once this is 1. */
export const LIMITED_CALLS_ABI = [
  {
    type: "function",
    name: "callCounts",
    stateMutability: "view",
    inputs: [
      { name: "delegationManager", type: "address" },
      { name: "delegationHash", type: "bytes32" },
    ],
    outputs: [{ name: "count", type: "uint256" }],
  },
] as const;

const PERIOD_ENFORCER_ABI = [
  {
    type: "function",
    name: "getAvailableAmount",
    stateMutability: "view",
    inputs: [
      { name: "_delegationHash", type: "bytes32" },
      { name: "_delegationManager", type: "address" },
      { name: "_terms", type: "bytes" },
    ],
    outputs: [
      { name: "availableAmount_", type: "uint256" },
      { name: "isNewPeriod_", type: "bool" },
      { name: "currentPeriod_", type: "uint256" },
    ],
  },
] as const;

/** SingleDefault execution mode: one execution, revert on failure. */
const SINGLE_DEFAULT_MODE = `0x${"0".repeat(64)}` as Hex;

export interface Execution {
  readonly target: Address;
  readonly value: bigint;
  readonly callData: Hex;
}

export function nativeTransferExecution(to: Address, amountWei: bigint): Execution {
  return { target: to, value: amountWei, callData: "0x" };
}

export function erc20TransferExecution(token: Address, to: Address, amount: bigint): Execution {
  return { target: token, value: 0n, callData: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) };
}

/** Calldata for DelegationManager.redeemDelegations with one permission context and one execution. */
export function redeemCalldata(context: Hex, execution: Execution): Hex {
  const [executionCalldata] = encodeExecutionCalldatas([[{ target: execution.target, value: execution.value, callData: execution.callData }]]);
  return encodeFunctionData({
    abi: DELEGATION_MANAGER_ABI,
    functionName: "redeemDelegations",
    args: [[encodeDelegations(context)], [SINGLE_DEFAULT_MODE], [executionCalldata as Hex]],
  });
}

/**
 * Calldata for one redeemDelegations call that makes several payments, each under its own
 * permission entry in SingleDefault mode. MetaMask's permission enforcers refuse batch mode, but
 * the DelegationManager runs every entry of the arrays in one transaction, and any revert undoes
 * all of them. Each entry's enforcers count it, so a period limit holds across the entries.
 */
export function redeemManyCalldata(items: readonly { readonly context: Hex; readonly execution: Execution }[]): Hex {
  const calldatas = encodeExecutionCalldatas(items.map((i) => [{ target: i.execution.target, value: i.execution.value, callData: i.execution.callData }]));
  return encodeFunctionData({
    abi: DELEGATION_MANAGER_ABI,
    functionName: "redeemDelegations",
    args: [items.map((i) => encodeDelegations(i.context)), items.map(() => SINGLE_DEFAULT_MODE), calldatas as Hex[]],
  });
}

/**
 * The permission context with one more delegation in front: the session key lets anyone redeem it.
 * It adds no rule of its own, so the user's permission (payee, amount, dates) still decides every
 * payment. Signed here with the kit's pure helpers; the kit's actions would report to its analytics.
 */
export async function openClaimContext(session: LocalAccount, context: Hex, delegationManager: Address, chainId: number): Promise<Hex> {
  return (await ticketContext(session, context, [], delegationManager, chainId)).context;
}

/** A delegation the session key signed in front of a permission, and the context with it. */
export interface SignedTicket {
  readonly context: Hex;
  /** The new leaf, as disableDelegation takes it. */
  readonly delegation: DecodedDelegation;
  /** Its EIP-712 hash: the ticket's id, and the key LimitedCallsEnforcer counts its use under. */
  readonly hash: Hex;
}

/**
 * The permission context with a ticket in front: the session key lets anyone redeem it under `caveats`
 * (core/automations/tickets.ts ticketCaveats), which can only narrow the permission. No caveats: an
 * open claim step. The session key alone can turn the ticket off again (disableDelegation from it).
 */
export async function ticketContext(session: LocalAccount, context: Hex, caveats: readonly DecodedCaveat[], delegationManager: Address, chainId: number): Promise<SignedTicket> {
  const chain = decodeDelegations(context);
  const parent = chain[0];
  // error-message-ok: the automations service catches it and shows its own message on the card
  if (!parent || parent.delegate.toLowerCase() !== session.address.toLowerCase()) throw new Error("The permission is not for this key.");
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const unsigned = {
    delegate: ANY_DELEGATE,
    delegator: session.address,
    authority: hashDelegation(parent),
    caveats: caveats.map((c) => ({ enforcer: c.enforcer as Address, terms: c.terms, args: c.args })),
    salt,
    signature: "0x" as Hex,
  };
  const signature = await session.signTypedData({
    domain: { chainId, name: "DelegationManager", version: "1", verifyingContract: delegationManager },
    types: SIGNABLE_DELEGATION_TYPED_DATA,
    primaryType: "Delegation",
    message: toDelegationStruct(unsigned),
  });
  const signed = { ...unsigned, signature };
  const delegation = { ...signed, salt: BigInt(salt) };
  return { context: encodeDelegations([signed, ...chain]), delegation, hash: hashDelegation(signed) as Hex };
}

/** Calldata for the user's own wallet to revoke a permission (no app needed: any wallet can send it). */
export function disableDelegationCalldata(delegation: {
  delegate: string;
  delegator: string;
  authority: string;
  caveats: readonly { enforcer: string; terms: Hex; args: Hex }[];
  salt: bigint;
  signature: Hex;
}): Hex {
  return encodeFunctionData({
    abi: DELEGATION_MANAGER_ABI,
    functionName: "disableDelegation",
    args: [
      {
        delegate: delegation.delegate as Address,
        delegator: delegation.delegator as Address,
        authority: delegation.authority as Hex,
        caveats: delegation.caveats.map((c) => ({ enforcer: c.enforcer as Address, terms: c.terms, args: c.args })),
        salt: delegation.salt,
        signature: delegation.signature,
      },
    ],
  });
}

export interface GrantChainState {
  readonly revoked: boolean;
  readonly paused: boolean;
  /** Still available in the current period (wei or token units), read from the enforcer. */
  readonly available: bigint;
  /** The user's account code points at the pinned MetaMask delegator (EIP-7702). */
  readonly accountUpgraded: boolean;
  readonly accountCode: Hex;
  /** Pinned contracts whose code differs from the pinned hash (empty when all match). */
  readonly codeMismatches: readonly string[];
}

export type RedeemOutcome =
  | { readonly status: "confirmed"; readonly hash: Hex; readonly gasUsed: bigint; readonly blockNumber: bigint }
  | { readonly status: "reverted"; readonly hash: Hex; readonly gasUsed: bigint; readonly blockNumber: bigint }
  | { readonly status: "refused"; readonly reason: string };

export interface RedeemerOptions {
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly framework: DelegationFrameworkConfig;
  /** Sends every request (reads and the session key's transactions). The page passes one that adds
   * the chat token, for the chat server's network relay (POST /rpc). Default: the browser's fetch. */
  readonly fetchFn?: typeof fetch;
}

export class DelegationRedeemer {
  readonly #client: PublicClient;
  readonly #opts: RedeemerOptions;
  readonly #chain;

  constructor(opts: RedeemerOptions) {
    this.#opts = opts;
    this.#chain = defineChain({
      id: opts.chainId,
      name: `chain-${opts.chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [opts.rpcUrl] } },
    });
    this.#client = createPublicClient({ chain: this.#chain, transport: this.#transport() }) as PublicClient;
  }

  #transport() {
    return http(this.#opts.rpcUrl, this.#opts.fetchFn ? { fetchFn: this.#opts.fetchFn } : undefined);
  }

  /** The RPC must report the configured chain before anything is read or sent. */
  async assertChain(): Promise<void> {
    const id = await this.#client.getChainId();
    if (id !== this.#opts.chainId) throw new Error(`The app's network connection is on chain ${id}, but automatic payments need chain ${this.#opts.chainId}. Check network.rpc_url in ethps.local.toml (the chat server uses it), restart the chat server, then reload.`);
  }

  /** Current gas price (wei per gas) from the app's RPC. */
  async gasPrice(): Promise<bigint> {
    return this.#client.getGasPrice();
  }

  async balance(address: Address): Promise<bigint> {
    return this.#client.getBalance({ address });
  }

  async tokenBalance(token: Address, owner: Address): Promise<bigint> {
    return this.#client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  }

  /** Everything the controller re-reads before an automatic payment. */
  async state(grant: Grant): Promise<GrantChainState> {
    const fw = this.#opts.framework;
    const enforcer = grant.asset.kind === "native" ? fw.enforcers.NativeTokenPeriodTransferEnforcer : fw.enforcers.ERC20PeriodTransferEnforcer;
    const [revoked, paused, avail, accountCode, codeMismatches] = await Promise.all([
      this.#client.readContract({ address: fw.delegationManager as Address, abi: DELEGATION_MANAGER_ABI, functionName: "disabledDelegations", args: [grant.delegationHash] }),
      this.#client.readContract({ address: fw.delegationManager as Address, abi: DELEGATION_MANAGER_ABI, functionName: "paused" }),
      this.#client.readContract({ address: enforcer as Address, abi: PERIOD_ENFORCER_ABI, functionName: "getAvailableAmount", args: [grant.delegationHash, fw.delegationManager as Address, grant.periodTerms] }),
      this.#client.getCode({ address: grant.account }).then((c) => (c ?? "0x") as Hex),
      this.codeMismatches([fw.delegationManager, fw.statelessDelegator, enforcer]),
    ]);
    return {
      revoked,
      paused,
      available: avail[0],
      accountUpgraded: accountCode.toLowerCase() === delegationDesignator(fw.statelessDelegator),
      accountCode,
      codeMismatches,
    };
  }

  /** Addresses whose code hash differs from the pinned one. */
  async codeMismatches(addresses: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const address of addresses) {
      const code = (await this.#client.getCode({ address: address as Address })) ?? "0x";
      const pinned = this.#opts.framework.codeHashes[address.toLowerCase()];
      if (!pinned || code === "0x" || keccak256(code) !== pinned) out.push(address);
    }
    return out;
  }

  /**
   * Sends everything the session key holds, minus the fee, back to the user's account (for when a
   * permission ends or the key is deleted). Returns null when there is too little to pay the fee.
   */
  async returnGasMoney(session: LocalAccount, to: Address): Promise<{ hash: Hex; amount: bigint } | null> {
    const [balance, fees] = await Promise.all([this.#client.getBalance({ address: session.address }), this.#client.estimateFeesPerGas()]);
    // An upgraded (EIP-7702) account runs its delegator's code on receiving ETH, so 21,000 gas is not enough.
    const gas = ((await this.#client.estimateGas({ account: session.address, to, value: 1n })) * 12n) / 10n;
    const maxFeePerGas = fees.maxFeePerGas * 2n; // headroom for a rising base fee
    const amount = balance - gas * maxFeePerGas;
    if (amount <= 0n) return null;
    const wallet = createWalletClient({ account: session, chain: this.#chain, transport: this.#transport() });
    const hash = (await wallet.sendTransaction({ to, value: amount, gas, maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas })) as Hex;
    const receipt = await this.#client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Sending the gas money back reverted: ${hash}`);
    return { hash, amount };
  }

  /** Simulates the redemption from the session key; returns null if it would succeed, else the reason. */
  async simulate(session: Address, grant: Grant, execution: Execution): Promise<string | null> {
    try {
      await this.#client.call({ account: session, to: grant.delegationManager, data: redeemCalldata(grant.context, execution) });
      return null;
    } catch (err) {
      return revertReason(err);
    }
  }

  /**
   * Several payments in one transaction from the session key (`redeemManyCalldata`): simulated
   * first, sent only if the simulation passes, all or nothing on chain. Every permission must be
   * redeemed through the same DelegationManager.
   */
  async redeemMany(session: LocalAccount, items: readonly { readonly grant: Grant; readonly execution: Execution }[]): Promise<RedeemOutcome> {
    const manager = items[0]?.grant.delegationManager;
    if (!manager || items.some((i) => i.grant.delegationManager.toLowerCase() !== manager.toLowerCase())) {
      return { status: "refused", reason: "These payments use different permission contracts, so they cannot be paid together." };
    }
    const data = redeemManyCalldata(items.map((i) => ({ context: i.grant.context, execution: i.execution })));
    try {
      await this.#client.call({ account: session.address as Address, to: manager, data });
    } catch (err) {
      return { status: "refused", reason: revertReason(err) };
    }
    const wallet = createWalletClient({ account: session, chain: this.#chain, transport: this.#transport() });
    const hash = (await wallet.sendTransaction({ to: manager, data })) as Hex;
    const receipt = await this.#client.waitForTransactionReceipt({ hash });
    return receipt.status === "success"
      ? { status: "confirmed", hash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber }
      : { status: "reverted", hash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber };
  }

  /**
   * Simulates, then sends from the session key and waits for the receipt.
   * `skipSimulation` (test pages only) sends even a payment the simulation refuses, with a fixed gas
   * limit, to show on a block explorer that the contracts themselves revert it. It costs gas.
   */
  async redeem(session: LocalAccount, grant: Grant, execution: Execution, opts: { skipSimulation?: boolean } = {}): Promise<RedeemOutcome> {
    if (!opts.skipSimulation) {
      const refused = await this.simulate(session.address as Address, grant, execution);
      if (refused) return { status: "refused", reason: refused };
    }
    const wallet = createWalletClient({ account: session, chain: this.#chain, transport: this.#transport() });
    const hash = (await wallet.sendTransaction({
      to: grant.delegationManager,
      data: redeemCalldata(grant.context, execution),
      ...(opts.skipSimulation ? { gas: 1_500_000n } : {}),
    })) as Hex;
    const receipt = await this.#client.waitForTransactionReceipt({ hash });
    return receipt.status === "success"
      ? { status: "confirmed", hash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber }
      : { status: "reverted", hash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber };
  }
}

/** A short, code-written reason from a revert (enforcer string, DelegationManager error, or selector). */
export function revertReason(err: unknown): string {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.reason) return clean(reverted.reason);
    const data = findRevertData(err);
    if (data) {
      try {
        const decoded = decodeErrorResult({ abi: DELEGATION_MANAGER_ABI, data }) as { errorName: string; args?: readonly unknown[] };
        // viem also decodes Solidity's built-in Error(string) / Panic(uint256) here.
        if (decoded.errorName === "Error") return clean(String(decoded.args?.[0] ?? "reverted"));
        if (decoded.errorName === "Panic") return `panic ${String(decoded.args?.[0] ?? "")}`;
        return decoded.errorName;
      } catch {
        if (data.startsWith("0x08c379a0")) {
          try {
            const decoded = decodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }], data });
            return clean(String(decoded.args?.[0] ?? "reverted"));
          } catch {
            /* fall through */
          }
        }
        return `reverted (${data.slice(0, 10)})`;
      }
    }
    const m = /reverted with reason: ([^\n]+)/.exec(err.message) ?? /execution reverted: ([^\n]+)/.exec(err.message);
    if (m?.[1]) return clean(m[1]);
    return clean(err.shortMessage);
  }
  return err instanceof Error ? clean(err.message) : "unknown error";
}

function findRevertData(err: BaseError): Hex | undefined {
  let found: Hex | undefined;
  err.walk((e) => {
    const data = (e as { data?: unknown }).data;
    if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) found = data as Hex;
    else if (typeof data === "object" && data !== null && typeof (data as { data?: unknown }).data === "string") found = (data as { data: Hex }).data;
    return false;
  });
  return found;
}

/** Removes control characters and caps length (node text is untrusted). */
function clean(s: string): string {
  return s.replace(/\p{Cc}/gu, " ").slice(0, 200);
}
