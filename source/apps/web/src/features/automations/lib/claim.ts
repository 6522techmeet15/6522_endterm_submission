/**
 * Receive a payment: the recipient's side of a payment the payer granted in MetaMask.
 *
 * The link is untrusted input: decodeClaimTicket checks it, the token shown comes from the app's own
 * list, and a claim is only sent to the app's own DelegationManager. Anyone with the link claims from
 * their connected wallet and pays the fee; the permission's payee rule sends the money only to the payee.
 */
import { parseUnits } from "viem";
import { ANY_DELEGATE, decodeClaimTicket, everyText, formatDuration, formatExactDate, isOnceOnly, type AutomationAsset, type ClaimTicket } from "#packages/core/automations/index.js";
import { decodeContext } from "#packages/adapters/wallets/metamask/advanced-permissions.js";
import { decodeErc20Period, decodeNativePeriod } from "#packages/core/permissions/index.js";
import { DELEGATION_FRAMEWORK } from "#packages/shared/config/delegation.js";
import type { TokenListEntry } from "#packages/shared/config/token-list.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import type { Tone } from "@/lib/utils";
import { amountText, type WalletPayment } from "./permission-pay";

export type TicketRead = { readonly ticket: ClaimTicket } | { readonly error: string } | null;

/** The ticket in a claim link's fragment (`#t=...`), its plain-words problem, or null when there is none. */
export function ticketFromHash(hash: string): TicketRead {
  const match = /(?:^#|&)t=([^&]*)/.exec(hash);
  if (!match) return null;
  try {
    return { ticket: decodeClaimTicket(match[1] ?? "") };
  } catch (err) {
    return { error: toErrorInfo(err).message };
  }
}

export const NOT_A_CLAIM_LINK_MESSAGE =
  "This is not a claim link: a claim link ends with #t= and a long code. Paste the whole link the payer sent you, then press Open link again.";

/** The ticket in pasted text: a whole claim link, the part from #t=, or the code alone. Null for empty text. */
export function ticketFromText(text: string): TicketRead {
  const plain = text.trim();
  if (plain === "") return null;
  const hashAt = plain.indexOf("#");
  if (hashAt >= 0) return ticketFromHash(plain.slice(hashAt)) ?? { error: NOT_A_CLAIM_LINK_MESSAGE };
  const code = plain.startsWith("t=") ? plain.slice(2) : plain;
  return /^[A-Za-z0-9_-]+$/.test(code) ? ticketFromHash(`#t=${code}`) : { error: NOT_A_CLAIM_LINK_MESSAGE };
}

export interface ClaimSetup {
  readonly chainId: number;
  readonly networkName: string;
  /** The app's own DelegationManager: the only contract a claim is sent to. */
  readonly delegationManager: string;
  readonly tokens: readonly TokenListEntry[];
  readonly nativeSymbol: string;
}

export interface ClaimDeps {
  readonly setup: ClaimSetup;
  /** The app's own network connection; empty: nothing can be claimed. */
  readonly rpcUrl: string;
  readonly explorerUrl?: string;
  /** The connected wallet: it sends the claim and pays the fee. Null before the page's wallet is ready. */
  readonly wallet: WalletPayment["wallet"] | null;
  readonly now?: () => number;
}

/** The asset as the app's trusted list names it (never the link's own symbol), or null for an unlisted token. */
export function trustedAsset(ticket: ClaimTicket, setup: Pick<ClaimSetup, "tokens" | "nativeSymbol">): AutomationAsset | null {
  if (ticket.asset.kind === "native") return { kind: "native", symbol: setup.nativeSymbol, decimals: 18 };
  const token = ticket.asset.token.toLowerCase();
  const entry = setup.tokens.find((t) => t.address.toLowerCase() === token);
  return entry ? { kind: "erc20", token: ticket.asset.token, symbol: entry.symbol, decimals: entry.decimals } : null;
}

/** Why the app will not claim with this link (empty when it can). */
export function ticketProblems(ticket: ClaimTicket, setup: ClaimSetup): string[] {
  const problems: string[] = [];
  if (ticket.chainId !== setup.chainId) {
    problems.push(`This claim link is for another network (chain ${ticket.chainId}), but this app works on ${setup.networkName}. Switch ETHPS to that network in your account menu if it is offered there, then open the link again.`);
  }
  if (ticket.delegationManager.toLowerCase() !== setup.delegationManager.toLowerCase()) {
    problems.push("This claim link names a permission contract that is not MetaMask's, so it cannot be claimed here. Ask the payer to send the link from the app again.");
  }
  if (ticket.delegate.toLowerCase() !== ANY_DELEGATE.toLowerCase()) {
    problems.push("This claim link was made for a claim key, which the app no longer uses. Ask the payer to send a new claim link from Activity.");
  }
  if (!trustedAsset(ticket, setup)) {
    problems.push("This claim link is for a token that is not on this app's list, so it cannot be claimed here. Ask the payer to pay in ETH or a listed token.");
  }
  return problems;
}

export type TicketStatus = "not_started" | "active" | "ended";

export function ticketStatus(ticket: ClaimTicket, nowSeconds: number): TicketStatus {
  if (nowSeconds >= ticket.expiry) return "ended";
  return nowSeconds < ticket.startTime ? "not_started" : "active";
}

export const STATUS_BADGE: Readonly<Record<TicketStatus, readonly [string, Tone]>> = {
  not_started: ["Not started", "neutral"],
  active: ["Can be claimed", "positive"],
  ended: ["Ended", "negative"],
};

/**
 * How much a claim takes by default: a period's amount (periodic), what the stream released and was
 * not claimed yet (stream), or the whole budget (allowance). Never more than the link's amount.
 */
export function defaultClaimAmount(ticket: ClaimTicket, stream: { readonly released: bigint; readonly spent: bigint } | null): bigint | null {
  const most = BigInt(ticket.amount);
  if (ticket.kind !== "stream") return most;
  if (!stream) return null;
  const left = stream.released - stream.spent;
  if (left <= 0n) return 0n;
  return left > most ? most : left;
}

export const CLAIM_AMOUNT_INVALID_MESSAGE = "Type the amount to claim as a number, like 0.05, then press Claim again.";

/** The typed amount in the asset's smallest unit, or the reason it cannot be claimed. */
export function parseClaimAmount(text: string, asset: AutomationAsset, most: bigint): { readonly amount: bigint } | { readonly error: string } {
  const plain = text.trim();
  if (!/^\d+(\.\d+)?$/.test(plain)) return { error: CLAIM_AMOUNT_INVALID_MESSAGE };
  const fraction = plain.split(".")[1] ?? "";
  if (fraction.length > asset.decimals) return { error: `${asset.symbol} has at most ${asset.decimals} decimal places. Type a shorter amount, then press Claim again.` };
  const amount = parseUnits(plain, asset.decimals);
  if (amount <= 0n) return { error: "The amount must be more than zero. Type the amount to claim, then press Claim again." };
  if (amount > most) return { error: `This link allows at most ${amountText(asset, most)}. Type a smaller amount, then press Claim again.` };
  return { amount };
}

const KIND_TEXT: Readonly<Record<ClaimTicket["kind"], string>> = {
  periodic: "A payment of a fixed amount, once per period",
  stream: "A stream: money is released every second until the end date",
  allowance: "A budget you can claim from until the end date",
};

export interface TicketRow {
  readonly label: string;
  readonly text: string;
  readonly mono?: boolean;
  /** An explorer page for the value. */
  readonly href?: string;
}

const PERIOD_RULES = new Set(
  Object.values(DELEGATION_FRAMEWORK).flatMap((fw) => [fw.enforcers.NativeTokenPeriodTransferEnforcer, fw.enforcers.ERC20PeriodTransferEnforcer].map((a) => a.toLowerCase())),
);

/** How often a periodic link pays, from the payer's signed period rule; null when it is not one or cannot be read. */
export function ticketPeriod(ticket: ClaimTicket): number | null {
  if (ticket.kind !== "periodic") return null;
  try {
    const chain = decodeContext(ticket.context).delegations;
    // A ticket inside a spend limit: its own leaf allows one use, whatever the limit's period, so it is paid once.
    if (chain.length > 1 && Object.values(DELEGATION_FRAMEWORK).some((fw) => isOnceOnly(fw, chain[0]?.caveats ?? []))) return Math.max(1, ticket.expiry - ticket.startTime);
    // A recurring ticket's own period rule (on its leaf) comes before the spend limit's (the payer's grant).
    for (const d of chain.length > 1 ? [chain[0], chain.at(-1)] : [chain.at(-1)]) {
      for (const c of d?.caveats ?? []) {
        if (!PERIOD_RULES.has(c.enforcer.toLowerCase())) continue;
        const seconds = (decodeNativePeriod(c.terms) ?? decodeErc20Period(c.terms))?.periodSeconds;
        if (seconds && seconds > 0) return seconds;
      }
    }
  } catch {
    // not readable: the general wording
  }
  return null;
}

/** The link's terms. Amounts use the app's own token list; the link's title is labelled as such. */
export function ticketRows(ticket: ClaimTicket, asset: AutomationAsset, explorerUrl?: string): TicketRow[] {
  const most = amountText(asset, BigInt(ticket.amount));
  const period = ticketPeriod(ticket);
  // One period from start to end: paid once.
  const once = period !== null && ticket.expiry - ticket.startTime <= period;
  const rows: TicketRow[] = [];
  if (ticket.title) rows.push({ label: "Title in the link", text: ticket.title });
  rows.push({ label: "Kind", text: once ? "A payment, once" : period !== null ? `A repeating payment, every ${everyText(period)}` : KIND_TEXT[ticket.kind] });
  if (ticket.kind !== "periodic") rows.push({ label: "At most", text: most });
  else rows.push({ label: "Amount", text: once ? most : period !== null ? `${most} every ${everyText(period)}` : `${most} per claim` });
  if (ticket.startTime > 0) rows.push({ label: once ? "Can be claimed from" : "From", text: formatExactDate(ticket.startTime) });
  rows.push({ label: "Ends", text: once ? `${formatExactDate(ticket.expiry)} (${formatDuration(ticket.expiry - ticket.startTime)} to claim it)` : formatExactDate(ticket.expiry) });
  rows.push({ label: "Paid to", text: ticket.payee, mono: true, ...(explorerUrl ? { href: `${explorerUrl}/address/${ticket.payee}` } : {}) });
  rows.push({ label: "Who can claim", text: "Anyone with this link, from their own wallet. They pay the network fee." });
  rows.push({ label: "Permission ID", text: ticket.permissionId, mono: true });
  return rows;
}

export const NO_CONNECTION_MESSAGE =
  "This app has no network connection set up for claims, so nothing can be claimed. Set network.rpc_url in ethps.toml, then reload the page.";
export const NO_LINK_MESSAGE = "Paste the claim link the payer sent you first, then press Open link.";
export const UNEXPECTED_MESSAGE = "Something unexpected went wrong in this section. Reload the page and try again.";
