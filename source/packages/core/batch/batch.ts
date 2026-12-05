import { AbiCoder, getAddress, Interface, sha256, toUtf8Bytes } from "ethers";
import type { NetworkConfig } from "../../shared/config/networks.js";
import { DELEGATION_FRAMEWORK, delegationDesignator } from "../../shared/config/delegation.js";
import type { Address, AtomicBatchSupport, BatchCall, Hex, ObservedTransaction, TransactionWallet } from "../wallet/types.js";

/**
 * EIP-5792 batches as MetaMask sends them: one transaction from the user's account to itself
 * (EIP-7702 code), calling ERC-7821 `execute(bytes32 mode, bytes executionData)` with
 * `mode = 0x01 00 …` (batch, revert everything on any failure) and
 * `executionData = abi.encode((address,uint256,bytes)[])`, one entry per call, in order.
 *
 * Read from MetaMask's source (`generateEIP7702BatchTransaction`, MetaMask/core 0e2c0c5) and
 * checked against a real batch on Sepolia (2026-11-17). This module only encodes and compares;
 * it never decides whether a batch may be sent.
 */

/** MetaMask's default batch size limit (it can lower it remotely; error 5740 then). */
export const MAX_BATCH_CALLS = 10;

/**
 * Most payments in one request (#410). A request of more than MAX_BATCH_CALLS is shown and sent
 * as consecutive groups of at most MAX_BATCH_CALLS, one MetaMask confirmation each.
 */
export const MAX_REQUEST_PAYMENTS = 100;

/** ERC-7579 mode: call type 0x01 (batch), exec type 0x00 (default: any failure reverts all). */
export const BATCH_DEFAULT_MODE = `0x01${"0".repeat(62)}` as Hex;

const EXECUTE = new Interface(["function execute(bytes32 mode, bytes executionData) payable"]);
const CALLS_TYPE = "tuple(address,uint256,bytes)[]";

export const BATCH_EXECUTE_SELECTOR = EXECUTE.getFunction("execute")!.selector as Hex;

export function encodeBatchExecute(calls: readonly BatchCall[]): Hex {
  const executionData = AbiCoder.defaultAbiCoder().encode([CALLS_TYPE], [calls.map((c) => [c.to, c.value, c.data])]);
  return EXECUTE.encodeFunctionData("execute", [BATCH_DEFAULT_MODE, executionData]) as Hex;
}

/** The calls inside an `execute` call data, or null when it is not exactly that shape. */
export function decodeBatchExecute(data: Hex): { readonly mode: Hex; readonly calls: BatchCall[] } | null {
  try {
    if (data.slice(0, 10).toLowerCase() !== BATCH_EXECUTE_SELECTOR) return null;
    const [mode, executionData] = EXECUTE.decodeFunctionData("execute", data) as unknown as [string, string];
    const [raw] = AbiCoder.defaultAbiCoder().decode([CALLS_TYPE], executionData) as unknown as [[string, bigint, string][]];
    const calls = raw.map(([to, value, callData]) => ({ to: getAddress(to) as Address, value: BigInt(value), data: callData.toLowerCase() as Hex }));
    // Re-encoding must give back the same bytes: no trailing or hidden data.
    const canonical = EXECUTE.encodeFunctionData("execute", [mode, AbiCoder.defaultAbiCoder().encode([CALLS_TYPE], [calls.map((c) => [c.to, c.value, c.data])])]);
    if (canonical.toLowerCase() !== data.toLowerCase()) return null;
    return { mode: mode.toLowerCase() as Hex, calls };
  } catch {
    return null;
  }
}

/**
 * The digest the user approves for a batch: chain, sender, every member's own approval digest and
 * every call, in order. Changing, adding, removing or reordering anything changes it.
 */
export function batchDigest(chainId: number, from: Address, members: readonly { readonly digest: string; readonly call: BatchCall }[]): string {
  const canonical = JSON.stringify({
    kind: "eip5792-batch",
    chainId,
    from: from.toLowerCase(),
    members: members.map((m) => ({ digest: m.digest, to: m.call.to.toLowerCase(), value: m.call.value.toString(), data: m.call.data.toLowerCase() })),
  });
  return `sha256:${sha256(toUtf8Bytes(canonical)).slice(2)}`;
}

/**
 * Compares the transaction the wallet broadcast with the approved batch. Returns what differs, in
 * plain words for a message ("recipient of payment 2"); empty when it is exactly the batch.
 * `delegator` is the only contract an EIP-7702 authorization may point the account to.
 */
export function batchMismatches(
  observed: ObservedTransaction,
  expected: { readonly from: Address; readonly chainId: number; readonly calls: readonly BatchCall[]; readonly delegator: Address | undefined },
): string[] {
  const out: string[] = [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(observed.from, expected.from)) out.push("sender");
  if (!observed.to || !same(observed.to, expected.from)) out.push("the account it was sent to");
  if (observed.value !== 0n) out.push("ETH attached to the transaction itself");
  if (observed.chainId !== null && observed.chainId !== expected.chainId) out.push("network");
  for (const target of observed.authorizationList ?? []) {
    if (!expected.delegator || !same(target, expected.delegator)) out.push("the smart account contract it upgrades to");
  }
  const decoded = decodeBatchExecute(observed.data);
  if (!decoded) {
    out.push("the list of payments (it is not a batch ETHPS can read)");
    return out;
  }
  if (decoded.mode !== BATCH_DEFAULT_MODE) out.push("all-or-nothing mode");
  if (decoded.calls.length !== expected.calls.length) out.push(`number of payments (${decoded.calls.length} instead of ${expected.calls.length})`);
  expected.calls.forEach((e, i) => {
    const got = decoded.calls[i];
    if (!got) return;
    const n = i + 1;
    if (!same(got.to, e.to)) out.push(`recipient of payment ${n}`);
    if (got.value !== e.value) out.push(`amount of payment ${n}`);
    if (!same(got.data, e.data)) out.push(`contents of payment ${n}`);
  });
  return out;
}

/** Whether the wallet can send `account`'s calls as one all-or-nothing batch, as ETHPS allows it. */
export async function batchSupport(wallet: TransactionWallet, network: Pick<NetworkConfig, "chainId" | "key">, account: Address): Promise<AtomicBatchSupport> {
  if (!wallet.getAtomicBatchSupport || !wallet.sendCalls || !wallet.getCallsStatus) return "none";
  const status = await wallet.getAtomicBatchSupport(account, network.chainId).catch((): AtomicBatchSupport => "none");
  if (status === "none") return "none";
  // The account must be a plain account (MetaMask upgrades it) or already point at the pinned
  // MetaMask delegator. Code anywhere else means another smart account: MetaMask refuses it, and
  // ETHPS could not check what it does.
  const code = await wallet.getCode(account).catch(() => null);
  if (code === null) return "none";
  if (code === "0x") return status;
  const pinned = DELEGATION_FRAMEWORK[network.key]?.statelessDelegator;
  return pinned && code.toLowerCase() === delegationDesignator(pinned) ? status : "none";
}
