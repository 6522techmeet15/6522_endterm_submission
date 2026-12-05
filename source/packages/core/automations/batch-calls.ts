/**
 * EIP-5792 calls for the MetaMask automations: what one `wallet_sendCalls` batch (atomicRequired:
 * true) asks MetaMask to do. Pure code: it builds calls and reads Uniswap quotes, but never signs,
 * sends or holds a key. The user approves every batch on MetaMask's own screen.
 *
 * Calls go only to ERC-20 tokens (approve, transfer), Uniswap's SwapRouter02 from the trusted
 * config, MetaMask's DelegationManager (disableDelegation), plain ETH transfers, and the account
 * itself (the upgrade batch). Amounts are bigint in the smallest unit. Addresses are kept as given;
 * the wallet adapter lower-cases them for MetaMask (`toRpcCall` in
 * packages/adapters/wallets/browser/eip1193-wallet.ts).
 */
import { encodeFunctionData, erc20Abi, isAddress } from "viem";
import type { Address, BatchCall, Hex } from "../wallet/types.js";
import { disableDelegationCalldata } from "../../adapters/wallets/session/delegation-redeemer.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import type { DecodedDelegation } from "../permissions/grant.js";
import { MAX_BATCH_CALLS } from "../batch/batch.js";
import { UINT256_MAX } from "../tokens/erc20.js";

/**
 * Most calls the app puts in one automation batch: MetaMask's own limit (MAX_BATCH_CALLS). Above it
 * MetaMask answers 5740 (BATCH_TOO_LARGE) and nothing is sent, so a longer list is split by the
 * caller (the rest in a next request) or refused with TOO_MANY_CALLS_MESSAGE.
 */
export const MAX_AUTOMATION_BATCH_CALLS = MAX_BATCH_CALLS;

/** An agent-named list longer than one MetaMask request takes. */
export const TOO_MANY_CALLS_MESSAGE = `MetaMask takes at most ${MAX_BATCH_CALLS} steps in one request, so nothing was prepared. Ask for ${MAX_BATCH_CALLS} or fewer at a time, then the rest in a next request.`;

const ZERO_ADDRESS = /^0x0{40}$/i;

/** Refuses an address MetaMask would refuse too (wrong length, bad checksum) before a card is made. */
function checkAddress(value: Address, what: string): void {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new AccessLayerError("INVALID_ARGUMENTS", `${what} is not valid, so nothing was sent. Check it, then ask again.`);
  }
}

/** Someone who receives money: a valid address that is not the zero address (nobody owns it). */
function checkPayee(value: Address, what: string): void {
  checkAddress(value, what);
  if (ZERO_ADDRESS.test(value)) {
    throw new AccessLayerError("INVALID_ARGUMENTS", `${what} is the zero address, which nobody owns, so anything sent there is lost. Check it, then ask again.`);
  }
}

function checkAmount(value: bigint, what: string): void {
  if (typeof value !== "bigint" || value < 0n || value > UINT256_MAX) {
    throw new AccessLayerError("INVALID_ARGUMENTS", `${what} is not a valid amount, so nothing was sent. Ask again with an amount of 0 or more.`);
  }
}

/* ---------------------------------------------------------------- payments and approvals */

/** Plain ETH transfer. `data` is "0x": the wallet adapter leaves it out, because MetaMask refuses "0x". */
export function nativeTransferCall(to: Address, amountWei: bigint): BatchCall {
  checkPayee(to, "The recipient address");
  checkAmount(amountWei, "The payment amount");
  return { to, value: amountWei, data: "0x" };
}

/** ERC-20 `transfer(to, amount)` on the token. Carries no ETH. */
export function erc20TransferCall(token: Address, to: Address, amount: bigint): BatchCall {
  checkAddress(token, "The token address");
  checkPayee(to, "The recipient address");
  checkAmount(amount, "The payment amount");
  return { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) };
}

/** ERC-20 `approve(spender, amount)` on the token. Amount 0 takes an approval back. */
export function erc20ApproveCall(token: Address, spender: Address, amount: bigint): BatchCall {
  checkAddress(token, "The token address");
  checkAddress(spender, "The address of the approved contract");
  checkAmount(amount, "The approval amount");
  return { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }) };
}

/** `approve(spender, 0)` for each approval: one call per entry, in the same order (labels can follow the input). */
export function revokeApprovalCalls(approvals: readonly { readonly token: Address; readonly spender: Address }[]): BatchCall[] {
  return approvals.map((a) => erc20ApproveCall(a.token, a.spender, 0n));
}

/* ---------------------------------------------------------------- account and permissions */

/**
 * The upgrade batch: two zero-value calls from the account to itself, with no data. MetaMask runs
 * batches through its own EIP-7702 smart account, so sending this upgrades the account first (the
 * plan's Sepolia test on 21 Nov 2026 upgraded an account with exactly this batch, 69,867 gas).
 */
export function upgradeCalls(account: Address): BatchCall[] {
  checkAddress(account, "Your account address");
  return [
    { to: account, value: 0n, data: "0x" },
    { to: account, value: 0n, data: "0x" },
  ];
}

/**
 * DelegationManager `disableDelegation(leaf)`: turns one permission off for good. The leaf is the
 * delegation the permission's id names (GrantedPermissionInfo.delegations[0]); only its delegator,
 * the user's account, can disable it, and the batch is sent from that account.
 */
export function disableDelegationCall(delegationManager: Address, leaf: DecodedDelegation): BatchCall {
  checkAddress(delegationManager, "The address of MetaMask's permission contract");
  let data: Hex;
  try {
    data = disableDelegationCalldata(leaf);
  } catch {
    throw new AccessLayerError(
      "INVALID_ARGUMENTS",
      "This permission's saved details could not be read, so it cannot be turned off from here and nothing was sent. Ask the assistant to list your permissions again, then try once more.",
    );
  }
  return { to: delegationManager, value: 0n, data };
}

/**
 * Moves balances to a backup address: one ERC-20 `transfer` of the whole balance per token (tokens
 * first), then the ETH balance minus `gasReserveWei`, which stays for the batch's network fee (ETH
 * last). Zero balances are skipped, a token listed twice moves once, and there is no ETH call when
 * the reserve covers the whole ETH balance. Label the card from the calls returned, not the input.
 */
export function sweepCalls(
  backup: Address,
  balances: { readonly nativeWei: bigint; readonly tokens: readonly { readonly token: Address; readonly amount: bigint }[] },
  gasReserveWei: bigint,
): BatchCall[] {
  checkPayee(backup, "The backup address");
  checkAmount(gasReserveWei, "The amount kept for network fees");
  const calls: BatchCall[] = [];
  const moved = new Set<string>();
  for (const t of balances.tokens) {
    if (t.amount <= 0n || moved.has(t.token.toLowerCase())) continue;
    calls.push(erc20TransferCall(t.token, backup, t.amount));
    moved.add(t.token.toLowerCase());
  }
  const eth = balances.nativeWei - gasReserveWei;
  if (eth > 0n) calls.push(nativeTransferCall(backup, eth));
  return calls;
}
