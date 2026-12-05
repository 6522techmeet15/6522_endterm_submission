import { formatEther, formatUnits, ZeroAddress } from "ethers";
import type { Address, UnsignedTransaction } from "../wallet/types.js";
import { TransferIntentSchema, type Erc20TransferIntent, type TransferIntent } from "../intent/transfer.js";
import { checksumOrNull } from "../permissions/address-book.js";
import type { SpendingPolicy } from "../permissions/policy.js";

/**
 * Deterministic checks. No model output can change a check's result except through the
 * proposal fields being checked. Offline checks need no chain state; online checks are pure
 * functions over state the controller fetched from the wallet/RPC.
 */
/** "1", "0.25": an ETH amount as people write it (formatEther gives "1.0"). */
export function ethAmountText(wei: bigint): string {
  const eth = formatEther(wei);
  return eth.endsWith(".0") ? eth.slice(0, -2) : eth;
}

export type CheckStatus = "pass" | "fail" | "warn" | "skipped";

export type CheckId =
  | "recipient_source"
  | "amount_source"
  | "asset_source"
  | "schema"
  | "recipient_valid"
  | "recipient_known"
  | "recipient_lookalike"
  | "recipient_named_contact"
  | "amount_positive"
  | "chain_configured"
  | "policy_chain_allowed"
  | "policy_spending_limit"
  // Daily and weekly spending budgets (#108): packages/core/controller/budget-guard.ts
  | "policy_budget"
  | "policy_recipient_allowlist"
  | "approval_required"
  | "wallet_connected"
  | "sender_matches"
  | "wallet_chain"
  | "gas_estimate"
  | "sufficient_balance"
  | "self_transfer"
  // ERC-20 transfers only
  | "token_trusted"
  | "policy_token_limit"
  | "recipient_not_token"
  | "token_contract"
  | "token_balance"
  // Uniswap swaps only
  | "swap_configured"
  | "swap_slippage"
  | "swap_min_out"
  | "swap_max_in"
  | "swap_price"
  | "swap_allowance"
  | "swap_fair_price"
  // ETH transfers of a dollar amount only: the ETH/USD price it was converted at still holds
  | "usd_rate_current"
  // Transfers to an ENS name only: the name still points to the recipient (#180)
  | "recipient_ens"
  // Approvals for a swap only
  | "approve_spender"
  // Batches (several payments in one transaction) only: all payments together
  | "batch_eth_total"
  | "batch_token_total"
  | "batch_limit"
  | "batch_duplicates"
  | "batch_simulation"
  // Automatic (pre-authorised) payments only: packages/core/validation/automation.ts
  | "auto_enabled"
  | "auto_action_kind"
  | "auto_recipient"
  | "auto_provenance"
  | "auto_conversation"
  | "auto_rate"
  | "auto_once"
  | "grant_found"
  | "grant_live"
  | "grant_code"
  | "grant_covers"
  | "grant_remaining"
  | "session_gas"
  // ERC-20 revokes only
  | "spender_valid"
  | "allowance_exists"
  | "revoke_not_pending"
  // CoW limit orders (packages/core/limit)
  | "limit_amount"
  | "limit_price"
  | "limit_market"
  | "limit_fair_price"
  | "limit_balance"
  | "limit_allowance"
  | "limit_fee"
  | "limit_order_open";

export interface CheckResult {
  readonly id: CheckId;
  readonly status: CheckStatus;
  readonly message: string;
}

export const c = (id: CheckId, status: CheckStatus, message: string): CheckResult => ({ id, status, message });

export const hasFailure = (checks: readonly CheckResult[]): boolean => checks.some((x) => x.status === "fail");

/**
 * What the app's trusted token list says about the token of an ERC-20 transfer. The caller reads
 * it from the registry every time; it is never taken from a stored proposal or from model output.
 */
export interface TokenPolicyContext {
  readonly listed: boolean;
  /** Per-transfer cap in the token's smallest unit. Every listed token has one. */
  readonly maxTransferRaw?: bigint;
  /** Trusted label and decimals, to show the cap in the user's units. */
  readonly symbol?: string;
  readonly decimals?: number;
}

/** "1.5 TDAI" when the decimals are known, else the raw number of smallest units. */
function tokenAmountText(raw: bigint, decimals: number | undefined, symbol: string | undefined): string {
  return decimals === undefined ? `${raw.toString()} smallest units` : `${formatUnits(raw, decimals)} ${symbol ?? "tokens"}`;
}

/** Shown when the app itself could not work something out; the user can only ask again. */
const ASK_AGAIN = "Ask the assistant to propose it again.";

/** Trust and cap checks for an ERC-20 transfer. Anything unclear is a failure, not a pass. */
function runTokenPolicyChecks(intent: Erc20TransferIntent, amount: bigint | null, token: TokenPolicyContext | undefined): CheckResult[] {
  if (!token) {
    return [
      c("token_trusted", "fail", `ETHPS could not look this token up in its trusted token list. ${ASK_AGAIN}`),
      c("policy_token_limit", "fail", `ETHPS could not find the transfer limit for this token. ${ASK_AGAIN}`),
    ];
  }
  const out: CheckResult[] = [];
  if (token.listed !== (intent.tokenTrust === "listed")) {
    out.push(c("token_trusted", "fail", "The token's status on the trusted list differs from when this transfer was proposed. Propose it again."));
  } else if (token.listed) {
    out.push(c("token_trusted", "pass", "Token is on the app's trusted token list."));
  } else {
    out.push(
      c(
        "token_trusted",
        "warn",
        "Token is NOT on the app's trusted token list. Its name and symbol come from the contract and may imitate another token. Check the contract address before sending.",
      ),
    );
  }
  if (!token.listed) {
    out.push(c("policy_token_limit", "skipped", "No transfer limit applies to a token that is not on the trusted list. Check the raw amount."));
  } else if (token.maxTransferRaw === undefined || amount === null) {
    out.push(c("policy_token_limit", "fail", `ETHPS could not find the transfer limit for this token. ${ASK_AGAIN}`));
  } else {
    out.push(
      amount <= token.maxTransferRaw
        ? c("policy_token_limit", "pass", "Amount is within the configured limit for this token.")
        : c(
            "policy_token_limit",
            "fail",
            `This is more than the app allows per transfer for this token (${tokenAmountText(token.maxTransferRaw, token.decimals, token.symbol)}). Ask again with that amount or less.`,
          ),
    );
  }
  return out;
}

/** Policy checks owned by the trusted user/application configuration. */
export function runPolicyChecks(intent: TransferIntent, policy: SpendingPolicy, token?: TokenPolicyContext): CheckResult[] {
  const out: CheckResult[] = [];
  const isToken = intent.kind === "erc20_transfer";
  out.push(
    policy.allowedChainIds.includes(intent.chainId)
      ? c("policy_chain_allowed", "pass", "Chain is permitted by policy.")
      : c("policy_chain_allowed", "fail", `Chain ${intent.chainId} is not one this app allows. Switch your wallet to the network this app is set up for, then ask again.`),
  );
  let amount: bigint | null = null;
  try {
    amount = BigInt(isToken ? intent.amountRaw : intent.amountWei);
  } catch {
    amount = null;
  }
  if (amount === null) {
    out.push(c("amount_positive", "fail", `The amount could not be read as a number. Ask again with a plain amount, such as 0.5.`));
  } else {
    out.push(
      amount > 0n
        ? c("amount_positive", "pass", "Amount is greater than zero.")
        : c("amount_positive", "fail", "The amount is zero. Ask again with an amount above zero."),
    );
    // The ETH limit is in wei and says nothing about a token amount; tokens have their own cap.
    if (!isToken) {
      out.push(
        amount <= policy.maxNativeTransferWei
          ? c("policy_spending_limit", "pass", `Amount is within the assistant's limit of ${ethAmountText(policy.maxNativeTransferWei)} ETH per transaction.`)
          : c(
              "policy_spending_limit",
              "fail",
              `This is more than the assistant may send in one transaction (${ethAmountText(policy.maxNativeTransferWei)} ETH, set in Settings). Ask again with that amount or less, or raise the limit in Settings.`,
            ),
      );
    }
  }
  if (isToken) out.push(...runTokenPolicyChecks(intent, amount, token));
  if (!policy.allowedRecipients) {
    out.push(c("policy_recipient_allowlist", "skipped", "No recipient allowlist is configured."));
  } else {
    const ok = policy.allowedRecipients.some((x) => x.toLowerCase() === intent.recipient.toLowerCase());
    out.push(
      ok
        ? c("policy_recipient_allowlist", "pass", "Recipient is on the permitted recipient list.")
        : c(
            "policy_recipient_allowlist",
            "fail",
            "This app only sends to a fixed list of addresses, and this recipient is not on it. Choose a recipient from that list.",
          ),
    );
  }
  out.push(
    policy.requireApproval
      ? c("approval_required", "pass", "Explicit user approval is required before the wallet is asked to sign.")
      : c("approval_required", "fail", APPROVAL_NOT_REQUIRED),
  );
  return out;
}

/** The app's own settings are wrong; nothing the user types can fix it. */
export const APPROVAL_NOT_REQUIRED =
  "The app's settings would send without asking you each time, which ETHPS does not allow. Nothing can be sent until the settings require your approval.";

export interface OfflineContext {
  readonly configuredChainId: number;
  readonly recipientSource?: "address_book" | "literal_address" | "ens";
  readonly recipientInAddressBook?: boolean;
  /** Contacts the recipient resembles without being one of them (address poisoning). Omit to skip the check. */
  readonly lookalikeContacts?: readonly { readonly name: string; readonly address: string }[];
  /** Other addresses the user deals with that the recipient imitates: their own account, or one they paid (AU-005). */
  readonly lookalikeKnown?: readonly { readonly address: string; readonly why: "own" | "paid" }[];
  /** ERC-20 transfers: the token's entry (or absence) in the trusted list. Missing means "deny". */
  readonly token?: TokenPolicyContext;
  /** ERC-20 transfers: true when the recipient is a token contract on the trusted list. */
  readonly recipientIsTokenContract?: boolean;
  /**
   * Contacts the user named in their own chat message (trusted: from the app, never the model).
   * Omit to skip the check, e.g. at execution time, when the message may be a later one.
   */
  readonly namedContacts?: readonly { readonly name: string; readonly address: string }[];
  /** The recipient address appears in the user's own message, so the user chose it. */
  readonly recipientTypedByUser?: boolean;
}

/** Checks that need no blockchain state. */
export function runOfflineChecks(intent: TransferIntent, policy: SpendingPolicy, ctx: OfflineContext): CheckResult[] {
  const out: CheckResult[] = [];
  const schema = TransferIntentSchema.safeParse(intent);
  out.push(
    schema.success
      ? c("schema", "pass", intent.kind === "erc20_transfer" ? "Intent matches the token transfer schema." : "Intent matches the native transfer schema.")
      : c("schema", "fail", `The assistant's proposal is incomplete or malformed, so it cannot be checked. ${ASK_AGAIN}`),
  );

  const recipient = checksumOrNull(intent.recipient);
  if (!recipient) {
    out.push(c("recipient_valid", "fail", "The recipient is not a valid Ethereum address. Check it for typos: it should be 0x followed by 40 letters and digits."));
  } else if (recipient === ZeroAddress) {
    out.push(c("recipient_valid", "fail", "The recipient is the zero address; anything sent there is lost for good. Use the real recipient's address."));
  }
  else out.push(c("recipient_valid", "pass", "Recipient is a valid address."));

  if (ctx.recipientSource === "address_book") {
    out.push(c("recipient_known", "pass", "Recipient was resolved from your address book."));
  } else if (ctx.recipientInAddressBook) {
    out.push(c("recipient_known", "pass", "Recipient address is in your address book."));
  } else {
    out.push(c("recipient_known", "warn", "Recipient is not in your address book. Verify every character of the address."));
  }

  const known = ctx.lookalikeKnown ?? [];
  if (ctx.lookalikeContacts !== undefined && ctx.lookalikeContacts.length === 0 && known.length > 0) {
    const what = known.map((x) => `${x.why === "own" ? "your own account" : "an address you paid before"} (${x.address})`).join(", ");
    out.push(
      c(
        "recipient_lookalike",
        "fail",
        `Recipient starts and ends like ${what} but is a different address. This is a common address-poisoning scam: a tiny transfer from a look-alike puts it in your history so it gets copied instead. If it is really correct, add it to your address book first.`,
      ),
    );
  } else if (ctx.lookalikeContacts !== undefined) {
    const names = ctx.lookalikeContacts.map((x) => x.name).join(", ");
    out.push(
      ctx.lookalikeContacts.length === 0
        ? c("recipient_lookalike", "pass", "Recipient does not imitate any address-book contact or address you paid before.")
        : c(
            "recipient_lookalike",
            "fail",
            `Recipient starts and ends like your contact ${names} but is a different address. This is a common address-poisoning scam. If it is really correct, add it to your address book first.`,
          ),
    );
  }

  if (ctx.namedContacts !== undefined) out.push(namedContactCheck(intent.recipient, ctx.namedContacts, ctx.recipientTypedByUser === true));

  out.push(
    intent.chainId === ctx.configuredChainId
      ? c("chain_configured", "pass", "Proposal targets the configured network.")
      : c("chain_configured", "fail", wrongChainMessage(intent.chainId, ctx.configuredChainId)),
  );
  if (intent.kind === "erc20_transfer") {
    // Tokens sent to a token contract are almost always lost: the contract cannot send them back.
    if (intent.recipient.toLowerCase() === intent.token.toLowerCase()) {
      out.push(c("recipient_not_token", "fail", "The recipient is the token's own contract. Tokens sent there are usually lost for good. Use the recipient's own account address."));
    } else if (ctx.recipientIsTokenContract) {
      out.push(c("recipient_not_token", "fail", "The recipient is a token contract, not an account. Tokens sent there are usually lost for good. Use the recipient's own account address."));
    } else {
      out.push(c("recipient_not_token", "pass", "Recipient is not a known token contract."));
    }
  }
  out.push(...runPolicyChecks(intent, policy, ctx.token));
  return out;
}

/**
 * "Pay Rahul's invoice" must pay Rahul's saved address. A different address means it came from
 * somewhere else (a document, a web page, the model) and contradicts the user's own words: it fails. One the user
 * typed themselves ("send it to Rahul at 0x…") is their call, but never silent: the card names both addresses, and a
 * conflict is never paid automatically (automation.ts auto_recipient). AU-004, AU-007.
 */
function namedContactCheck(
  recipient: string,
  named: readonly { readonly name: string; readonly address: string }[],
  typedByUser: boolean,
): CheckResult {
  if (named.length === 0) return c("recipient_named_contact", "skipped", "Your message names no address-book contact.");
  const match = named.find((x) => x.address.toLowerCase() === recipient.toLowerCase());
  if (match) return c("recipient_named_contact", "pass", `Recipient is the address saved for ${match.name}, whom you named.`);
  const names = named.map((x) => x.name).join(", ");
  if (typedByUser) {
    const saved = named.map((x) => `${x.name}: ${checksumOrNull(x.address) ?? x.address}`).join("; ");
    return c(
      "recipient_named_contact",
      "warn",
      `You named ${names}, but this pays ${checksumOrNull(recipient) ?? recipient}, the address you typed, not the address saved for them (${saved}). Approve only if you meant the address you typed.`,
    );
  }
  return c(
    "recipient_named_contact",
    "fail",
    `You asked about ${names}, but this transfer pays a different address than the one saved for ${names}. ` +
      "It may come from a tampered invoice or web page. If the new address is really correct, update your address book first.",
  );
}

/** A proposal made for another chain than the app's. */
export function wrongChainMessage(chainId: number, configured: number): string {
  return `This proposal is for chain ${chainId}, but this app works on chain ${configured}. ${ASK_AGAIN}`;
}

export interface OnlineState {
  readonly account: Address | null;
  readonly walletChainId: number | null;
  readonly balanceWei: bigint | null;
  readonly gasEstimate: bigint | null;
  readonly gasEstimateError?: string;
  readonly gasPriceWei: bigint | null;
  /**
   * ETH (value + estimated fee) of this session's transfers from the same account that were sent
   * to the wallet but have no receipt yet. A node's balance does not include them until they are mined.
   */
  readonly pendingSpendWei?: bigint;
  /** How many transfers `pendingSpendWei` covers. */
  readonly pendingCount?: number;
}

/** Live facts about the token of an ERC-20 transfer, read by the controller from the user's own RPC. */
export interface TokenOnlineState {
  /** Who receives the tokens. `tx.to` is the token contract, not the recipient. */
  readonly recipient: Address;
  readonly amountRaw: bigint;
  /** `balanceOf(sender)`; null when it could not be read. */
  readonly balanceRaw: bigint | null;
  /** Set when the contract's `decimals()` could not be read or disagrees with the trusted list. */
  readonly contractError?: string;
  /** Trusted decimals and label, to show amounts in the user's units. */
  readonly decimals?: number;
  readonly label?: string;
  /** Raw amount of this token in this session's transfers that were sent but have no receipt yet. */
  readonly pendingRaw?: bigint;
  /** How many transfers `pendingRaw` covers. */
  readonly pendingCount?: number;
}

/** " (counting 2 transfers still pending)", or "" when nothing is pending. */
function pendingNote(count: number | undefined): string {
  if (!count) return "";
  return ` (counting ${count} ${count === 1 ? "transfer" : "transfers"} still pending)`;
}

/** Checks over current wallet/blockchain state fetched by the controller. */
export function runOnlineChecks(tx: UnsignedTransaction, state: OnlineState, token?: TokenOnlineState): CheckResult[] {
  const out: CheckResult[] = [];
  if (!state.account) {
    out.push(c("wallet_connected", "fail", "No wallet account is connected. Connect your wallet, then ask again."));
    return out;
  }
  out.push(c("wallet_connected", "pass", "A wallet account is connected."));
  out.push(
    state.account.toLowerCase() === tx.from.toLowerCase()
      ? c("sender_matches", "pass", "Sender is the connected wallet account.")
      : c(
          "sender_matches",
          "fail",
          "Your wallet is now on a different account than the one this was checked for. Switch back to that account in your wallet, or ask again from this one.",
        ),
  );
  out.push(
    state.walletChainId === tx.chainId
      ? c("wallet_chain", "pass", "Wallet is on the expected network.")
      : c(
          "wallet_chain",
          "fail",
          `Your wallet is on chain ${state.walletChainId ?? "unknown"}, but this needs chain ${tx.chainId}. Switch networks in your wallet, then ask again.`,
        ),
  );
  if (state.gasEstimate === null) {
    out.push(
      c(
        "gas_estimate",
        "fail",
        `The test run of this transaction before sending did not pass. ${state.gasEstimateError ?? "Check the amount and your balances, then ask again."}`,
      ),
    );
  } else {
    out.push(c("gas_estimate", "pass", `Simulation succeeded; estimated gas ${state.gasEstimate.toString()}.`));
  }
  if (state.balanceWei === null || state.gasEstimate === null || state.gasPriceWei === null) {
    out.push(
      c(
        "sufficient_balance",
        "fail",
        state.gasEstimate === null && state.balanceWei !== null && state.gasPriceWei !== null
          ? "The network fee is unknown because the test run failed, so ETHPS cannot confirm you have enough ETH. Fix the problem above, then ask again."
          : "Could not read your ETH balance or the current network fee, so ETHPS cannot confirm you have enough. This is usually a brief network problem; try again.",
      ),
    );
  } else {
    const needed = tx.value + state.gasEstimate * state.gasPriceWei + (state.pendingSpendWei ?? 0n);
    const note = pendingNote(state.pendingCount);
    // A call that carries no ETH (token transfer, revoke) only needs the fee.
    const feeOnly = token !== undefined || tx.value === 0n;
    out.push(
      state.balanceWei >= needed
        ? c("sufficient_balance", "pass", (feeOnly ? "ETH balance covers the estimated fee" : "Balance covers amount plus estimated fee") + note + ".")
        : c(
            "sufficient_balance",
            "fail",
            feeOnly
              ? `Your account has ${formatEther(state.balanceWei)} ETH, but the network fee needs about ${formatEther(needed)} ETH${note}. Add ETH to this account, then try again.`
              : `Your account has ${formatEther(state.balanceWei)} ETH, but this needs about ${formatEther(needed)} ETH (amount plus network fee${note}). Send less or add ETH, then try again.`,
          ),
    );
  }
  if (token) {
    out.push(
      token.contractError === undefined
        ? c("token_contract", "pass", "Token contract answers as an ERC-20 with the expected decimals.")
        : c("token_contract", "fail", `The token contract did not answer as expected. ${token.contractError}`),
    );
    if (token.balanceRaw === null) out.push(c("token_balance", "fail", TOKEN_BALANCE_UNREADABLE));
    else {
      const note = pendingNote(token.pendingCount);
      out.push(
        token.balanceRaw >= token.amountRaw + (token.pendingRaw ?? 0n)
          ? c("token_balance", "pass", `Token balance covers the amount${note}.`)
          : c(
              "token_balance",
              "fail",
              `Your account has ${tokenAmountText(token.balanceRaw, token.decimals, token.label)}, but this sends ${tokenAmountText(token.amountRaw, token.decimals, token.label)}${note}. Send less or add tokens, then try again.`,
            ),
      );
    }
  }
  if (tx.from.toLowerCase() === (token ? token.recipient : tx.to).toLowerCase()) {
    out.push(c("self_transfer", "warn", "Recipient is the sender's own address."));
  }
  return out;
}

export const TOKEN_BALANCE_UNREADABLE =
  "Could not read your token balance, so ETHPS cannot confirm you have enough. This is usually a brief network problem; try again.";
