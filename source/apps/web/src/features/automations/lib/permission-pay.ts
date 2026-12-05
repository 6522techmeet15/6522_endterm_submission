/**
 * Paying from a MetaMask permission: "Pay now" in My schedules (the app's own key) and "Claim" under
 * Receive a payment on the Wallet page (whoever opened the claim link, from their connected
 * wallet). The sender calls MetaMask's DelegationManager.redeemDelegations with the signed permission
 * and one transfer; the DelegationManager and the permission's rules decide whether it may happen. Every
 * payment is simulated first, so one the rules refuse costs nothing.
 *
 * Nothing here is reachable from the model's tools: only a click on the page starts a payment.
 * Text from the network (revert reasons, error messages) is matched against known cases and never
 * shown; the user sees the messages written below.
 */
import { createPublicClient, createWalletClient, defineChain, formatEther, formatUnits, http, type PublicClient } from "viem";
import type { LocalAccount } from "viem";
import type { Address, Hex, TransactionWallet } from "#packages/core/wallet/index.js";
import {
  disableDelegationCalldata,
  erc20TransferExecution,
  nativeTransferExecution,
  redeemCalldata,
  revertReason,
  type Execution,
  type RedeemOutcome,
} from "#packages/adapters/wallets/session/delegation-redeemer.js";
import type { AutomationAsset } from "#packages/core/automations/index.js";
import type { DecodedDelegation } from "#packages/core/permissions/index.js";
import { fromProviderError } from "#packages/shared/errors/errors.js";
import { relayFetch } from "@/features/transfers/lib/automation";

/** Gas the key must be able to pay for before a payment is sent (the same budget automatic payments use). */
export const PAYMENT_GAS_BUDGET = 1_000_000n;
/** The same for a ticket inside a spend limit: its first payment used 1,151,996 gas on Sepolia (29 Nov 2026). */
export const TICKET_PAYMENT_GAS_BUDGET = 1_300_000n;
/** Gas the app's key must be able to pay for to cancel a ticket (Sepolia, 29 Nov 2026: 156,266). */
export const CANCEL_GAS_BUDGET = 250_000n;

/** A payment's outcome; "unknown": sent, but the network did not confirm it in time. */
export type KeyPayOutcome = RedeemOutcome | { readonly status: "unknown"; readonly hash: Hex };

/** What the page shows after a payment: written here, never taken from the network. */
export interface PayMessage {
  readonly tone: "positive" | "caution" | "negative";
  readonly text: string;
  /** The transaction, when one was sent. */
  readonly hash?: Hex;
}

/** The transfer a permission payment makes: ETH to the payee, or the token's transfer to the payee. */
export function executionFor(asset: AutomationAsset, to: Address, amount: bigint): Execution {
  return asset.kind === "native" ? nativeTransferExecution(to, amount) : erc20TransferExecution(asset.token, to, amount);
}

/** "0.05 ETH", in the asset's own units. */
export function amountText(asset: AutomationAsset, amount: bigint): string {
  return `${formatUnits(amount, asset.decimals)} ${asset.symbol}`;
}

/** A rough ETH figure for fees and gas balances: "0.00093", "0.012". */
export function approxEth(wei: bigint): string {
  if (wei <= 0n) return "0";
  const n = Number(formatEther(wei));
  if (n < 0.000001) return "less than 0.000001";
  return n >= 0.01 ? n.toFixed(3) : String(Number(n.toPrecision(2)));
}

/** The network fee one payment can cost at `gasPriceWei` (the budget the key must hold). */
export function paymentFeeWei(gasPriceWei: bigint, gas: bigint = PAYMENT_GAS_BUDGET): bigint {
  return gas * gasPriceWei;
}

/** The key cannot pay the network fee: what it holds, what is needed, and how to fix it. */
export function keyGasMessage(balanceWei: bigint, gasPriceWei: bigint, where: string, gas: bigint = PAYMENT_GAS_BUDGET): string {
  return `The key has ${approxEth(balanceWei)} ETH, but one payment can cost up to about ${approxEth(paymentFeeWei(gasPriceWei, gas))} ETH in network fees, so nothing was sent. ${where}`;
}

/* ------------------------------------------------------------------ streams */

/** The terms of a stream permission's rule, read from the signed delegation. */
export interface StreamTerms {
  /** Released at once at the start. */
  readonly initialAmount: bigint;
  /** Most the stream can ever release. */
  readonly maxAmount: bigint;
  readonly amountPerSecond: bigint;
  /** Unix seconds. */
  readonly startTime: number;
  /** The rule's contract: it keeps count of what was already paid. */
  readonly enforcer: Address;
}

/** Largest start time the stream rules accept (year 9999). */
const MAX_TIMESTAMP = 253_402_300_799;

/**
 * The stream rule in the leaf delegation, or null when there is none or more than one fits. ETH
 * stream terms are 128 bytes (initial, max, per second, start); token stream terms are 148 bytes
 * (the token first). `expect` narrows it to the cap and rate the app read, when it read them.
 */
export function streamTermsOf(
  leaf: DecodedDelegation | undefined,
  asset: AutomationAsset,
  expect: { readonly maxAmount?: bigint | null; readonly amountPerSecond?: bigint | null } = {},
): StreamTerms | null {
  if (!leaf) return null;
  const found: StreamTerms[] = [];
  for (const caveat of leaf.caveats) {
    const hex = caveat.terms.slice(2);
    if (!/^[0-9a-fA-F]*$/.test(hex)) continue;
    let body: string;
    if (asset.kind === "native" && hex.length === 256) body = hex;
    else if (asset.kind === "erc20" && hex.length === 296 && `0x${hex.slice(0, 40)}`.toLowerCase() === asset.token.toLowerCase()) body = hex.slice(40);
    else continue;
    const word = (i: number) => BigInt(`0x${body.slice(i * 64, i * 64 + 64)}`);
    const terms = { initialAmount: word(0), maxAmount: word(1), amountPerSecond: word(2), startTime: Number(word(3)), enforcer: caveat.enforcer as Address };
    if (terms.maxAmount <= 0n || terms.amountPerSecond <= 0n || terms.initialAmount > terms.maxAmount) continue;
    if (terms.startTime <= 0 || terms.startTime > MAX_TIMESTAMP) continue;
    if (expect.maxAmount != null && terms.maxAmount !== expect.maxAmount) continue;
    if (expect.amountPerSecond != null && terms.amountPerSecond !== expect.amountPerSecond) continue;
    found.push(terms);
  }
  return found.length === 1 ? found[0]! : null;
}

/** Released by `nowSeconds`: the initial amount at the start, then the rate per second, never more than the cap. */
export function streamReleased(t: Pick<StreamTerms, "initialAmount" | "maxAmount" | "amountPerSecond" | "startTime">, nowSeconds: number): bigint {
  if (nowSeconds < t.startTime) return 0n;
  const unlocked = t.initialAmount + t.amountPerSecond * BigInt(Math.floor(nowSeconds) - t.startTime);
  return unlocked > t.maxAmount ? t.maxAmount : unlocked;
}

const STREAM_STATE_ABI = [
  {
    type: "function",
    name: "streamingAllowances",
    stateMutability: "view",
    inputs: [
      { name: "delegationManager", type: "address" },
      { name: "delegationHash", type: "bytes32" },
    ],
    outputs: [
      { name: "initialAmount", type: "uint256" },
      { name: "maxAmount", type: "uint256" },
      { name: "amountPerSecond", type: "uint256" },
      { name: "startTime", type: "uint256" },
      { name: "spent", type: "uint256" },
    ],
  },
] as const;

/** The app's network connection: the chat server's relay, which needs the chat token. */
const relay = (rpcUrl: string) => http(rpcUrl, { fetchFn: relayFetch() });

/** A read-only client for the app's own network connection. */
export function appClient(rpcUrl: string, chainId: number): PublicClient {
  return createPublicClient({ chain: chainOf(rpcUrl, chainId), transport: relay(rpcUrl) }) as PublicClient;
}

/** What a stream already paid out, from its rule's contract; 0 before its first payment, null when it could not be read. */
export async function streamSpent(client: PublicClient, terms: StreamTerms, delegationManager: Address, permissionId: Hex): Promise<bigint | null> {
  try {
    const [, , , startTime, spent] = await client.readContract({
      address: terms.enforcer,
      abi: STREAM_STATE_ABI,
      functionName: "streamingAllowances",
      args: [delegationManager, permissionId],
    });
    return startTime === 0n ? 0n : spent;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ sending */

export interface KeyPayment {
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly signer: LocalAccount;
  readonly delegationManager: Address;
  /** The signed permission (opaque bytes for redeemDelegations). */
  readonly context: Hex;
  readonly execution: Execution;
}

export type WalletPayment = Omit<KeyPayment, "signer"> & { readonly wallet: Pick<TransactionWallet, "getAccount" | "getChainId" | "sendTransaction"> };

/** Reason code for a network connection on another chain than the permission's. */
export const WRONG_CHAIN = "wrong-chain";
/** Reason codes for a claim from the connected wallet. */
export const NO_WALLET = "no-wallet";
export const WALLET_WRONG_CHAIN = "wallet-wrong-chain";

/**
 * Simulates the payment from the key, then sends it and waits for the receipt. A refusal before
 * sending costs nothing. Used where the app has no checked grant (streams, a permission MetaMask
 * lists that this app did not request); the contracts enforce the signed terms.
 */
export function redeemWithKey(p: KeyPayment): Promise<KeyPayOutcome> {
  const wallet = createWalletClient({ account: p.signer, chain: chainOf(p.rpcUrl, p.chainId), transport: relay(p.rpcUrl) });
  return redeemFrom(p, p.signer.address as Address, (data) => wallet.sendTransaction({ to: p.delegationManager, data }) as Promise<Hex>);
}

/** The same from the connected wallet: it shows its own confirmation and pays the network fee. */
export async function redeemWithWallet(p: WalletPayment): Promise<KeyPayOutcome> {
  const from = await p.wallet.getAccount();
  if (!from) return { status: "refused", reason: NO_WALLET };
  if ((await p.wallet.getChainId()) !== p.chainId) return { status: "refused", reason: WALLET_WRONG_CHAIN };
  return redeemFrom(p, from, (data) => p.wallet.sendTransaction({ chainId: p.chainId, from, to: p.delegationManager, value: 0n, data }));
}

/** Runs the payment without sending it: null when the contracts would allow it now, else the reason. Costs nothing. */
export async function simulateRedeem(p: Omit<KeyPayment, "signer">, from: Address): Promise<string | null> {
  const client = appClient(p.rpcUrl, p.chainId);
  if ((await client.getChainId()) !== p.chainId) return WRONG_CHAIN;
  try {
    await client.call({ account: from, to: p.delegationManager, data: redeemCalldata(p.context, p.execution) });
    return null;
  } catch (err) {
    return revertReason(err);
  }
}

async function redeemFrom(p: Omit<KeyPayment, "signer">, from: Address, send: (data: Hex) => Promise<Hex>): Promise<KeyPayOutcome> {
  const refused = await simulateRedeem(p, from);
  if (refused) return { status: "refused", reason: refused };
  return waitFor(appClient(p.rpcUrl, p.chainId), await send(redeemCalldata(p.context, p.execution)));
}

/**
 * The app's key turns off a ticket it signed (DelegationManager.disableDelegation, which only the
 * delegation's signer may call): simulated, sent, and waited for. Only a click on Cancel starts it.
 */
export async function disableWithKey(p: {
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly signer: LocalAccount;
  readonly delegationManager: Address;
  readonly delegation: DecodedDelegation;
}): Promise<KeyPayOutcome> {
  const client = appClient(p.rpcUrl, p.chainId);
  if ((await client.getChainId()) !== p.chainId) return { status: "refused", reason: WRONG_CHAIN };
  const data = disableDelegationCalldata(p.delegation);
  try {
    await client.call({ account: p.signer.address, to: p.delegationManager, data });
  } catch (err) {
    return { status: "refused", reason: revertReason(err) };
  }
  const wallet = createWalletClient({ account: p.signer, chain: chainOf(p.rpcUrl, p.chainId), transport: relay(p.rpcUrl) });
  return waitFor(client, await wallet.sendTransaction({ to: p.delegationManager, data }));
}

/** The page's message for a cancel's outcome. */
export function cancelMessage(outcome: KeyPayOutcome): PayMessage {
  switch (outcome.status) {
    case "confirmed":
      return { tone: "positive", text: "Cancelled. The network confirmed it, so nothing can pay this any more, not even its claim link.", hash: outcome.hash };
    case "reverted":
      return { tone: "negative", text: "The cancel was sent but failed on the network, so this payment can still be made; the network fee was still paid. Press Cancel again.", hash: outcome.hash };
    case "unknown":
      return { tone: "caution", text: "The cancel was sent, but the network has not confirmed it yet. Check the transaction on the block explorer before you press Cancel again.", hash: outcome.hash };
    case "refused":
      return /alreadydisabled/.test(outcome.reason.toLowerCase())
        ? { tone: "positive", text: "This payment was already cancelled on the network, so nothing was sent." }
        : /wrong-chain/.test(outcome.reason)
          ? { tone: "negative", text: refusalMessage(outcome.reason) }
          : { tone: "negative", text: "The network would refuse this cancel, so nothing was sent. Reload the page, then press Cancel again." };
  }
}

async function waitFor(client: PublicClient, hash: Hex): Promise<KeyPayOutcome> {
  try {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    return receipt.status === "success"
      ? { status: "confirmed", hash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber }
      : { status: "reverted", hash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber };
  } catch {
    return { status: "unknown", hash };
  }
}

function chainOf(rpcUrl: string, chainId: number) {
  return defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

/* ------------------------------------------------------------------ messages */

const INSUFFICIENT_FEE_MESSAGE = "The account sending this does not have enough ETH to pay the network fee, so nothing was sent. Add a little ETH to it, then try again.";

/** Known refusals, most specific first. The reason is network text: it is only matched, never shown. */
const REFUSALS: readonly (readonly [RegExp, string])[] = [
  [/^no-wallet$/, "No wallet is connected, so nothing was sent. Press Connect wallet at the top of the page, then press Claim again."],
  [/^wallet-wrong-chain$/, "Your wallet is on another network than this payment, so nothing was sent. Switch your wallet to this app's network, then press Claim again."],
  [/^wrong-chain$/, "The app's network connection is on another network than this permission, so nothing was sent. Check network.rpc_url in ethps.toml, then reload the page."],
  [/cannotuseadisableddelegation/, "This permission was revoked, so it cannot pay any more. Nothing was sent."],
  [/expired-delegation/, "This permission has ended, so it cannot pay any more. Nothing was sent."],
  [/early-delegation|not-started|transfer-not-started/, "This permission has not started yet, so nothing was sent. Try again after its start date."],
  [/transfer-amount-exceeded/, "This is more than the permission allows in the current period, or this period was already paid, so nothing was sent. Try again when the next period starts."],
  [/allowance-exceeded/, "This is more than the permission has released or has left right now, so nothing was sent. Try a smaller amount, or wait until more is released."],
  [/value-too-high/, "This is more than the permission allows in one payment, so nothing was sent. Try a smaller amount."],
  [/limit-exceeded/, "This was already paid, or the permission was used as many times as it allows, so it cannot pay any more. Nothing was sent."],
  [/target-address-not-allowed|invalid-calldata|invalid-method|invalid-execution/, "The permission does not allow this payment (another recipient or another kind of transfer), so nothing was sent. Check the permission's recipient, then try again."],
  [/invaliddelegate/, "This permission cannot be used from this account, so nothing was sent. Ask the payer for a new claim link."],
  [/invaliddelegator|invalideoasignature|invaliderc1271signature|invalidauthority|invalidsignature/, "The network does not accept this permission's signature, so it cannot be used and nothing was sent. It has to be granted again."],
  [/enforcedpause/, "MetaMask's permission contract is paused right now, so no permission can pay. Nothing was sent; try again later."],
  [/insufficient funds/, INSUFFICIENT_FEE_MESSAGE],
  [/exceeds balance|insufficient balance|transfer amount exceeds|failed to transfer|failednativetokentransfer/, "The payer's account does not hold enough for this payment right now, so nothing was sent. Try again later."],
  [/fetch|network|timeout|timed out|http request failed|econnrefused|socket|rate limit|too many requests|\b50[23]\b|\b429\b/, "Could not reach the network to check this payment, so nothing was sent. Check your internet connection, then try again."],
];

/** The plain-words message for a payment the simulation refused. */
export function refusalMessage(reason: string): string {
  const text = reason.toLowerCase();
  for (const [pattern, message] of REFUSALS) if (pattern.test(text)) return message;
  return "The permission's rules refused this payment, so nothing was sent. Check the amount and the permission's dates, then try again.";
}

/** Lower-cased error text, for matching only. */
function errorText(err: unknown): string {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || typeof value !== "object" || value === null) return;
    const o = value as Record<string, unknown>;
    for (const key of ["message", "shortMessage", "details", "reason"]) if (typeof o[key] === "string") parts.push(o[key] as string);
    for (const key of ["cause", "error", "data"]) visit(o[key], depth + 1);
  };
  visit(err, 0);
  return parts.join(" | ").slice(0, 4000).toLowerCase();
}

/**
 * The message for a payment that threw (no outcome): the sender's fee money, the network, or a known
 * wallet error. The payment may have been sent before the error, so the message says how to check.
 */
export function payErrorMessage(err: unknown): string {
  const text = errorText(err);
  if (/insufficient funds/.test(text)) return INSUFFICIENT_FEE_MESSAGE;
  if (/fetch|network|timeout|timed out|http request failed|econnrefused|socket|rate limit|too many requests|\b50[23]\b|\b429\b/.test(text)) {
    return "Could not reach the network, so the app cannot tell whether the payment was sent. Look up the sending address on the block explorer before you try again.";
  }
  return fromProviderError(err).message;
}

/** The page's message for a payment outcome: paid, failed on the network, refused before sending, or not confirmed yet. */
export function outcomeMessage(outcome: KeyPayOutcome, paid: string): PayMessage {
  switch (outcome.status) {
    case "confirmed":
      return { tone: "positive", text: `Paid ${paid}. The network confirmed it.`, hash: outcome.hash };
    case "reverted":
      return { tone: "negative", text: "The payment was sent but failed on the network, so nothing was paid; the network fee was still paid. Check the amount and the permission's dates, then try again.", hash: outcome.hash };
    case "unknown":
      return { tone: "caution", text: "The payment was sent, but the network has not confirmed it yet. Check the transaction on the block explorer before you pay again.", hash: outcome.hash };
    case "refused":
      return { tone: "negative", text: refusalMessage(outcome.reason) };
  }
}
