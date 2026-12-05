/**
 * Structured error codes shared by the access layer, wallet adapters and agent tools.
 * Messages must never contain secrets, raw prompts or private wallet data.
 */
export type AccessLayerErrorCode =
  // Agent/tool input problems
  | "MALFORMED_JSON"
  | "INVALID_ARGUMENTS"
  /**
   * A value with more than one reading only the user can choose between ("until March": its first day or its last): the
   * model asks them. Not INVALID_ARGUMENTS, which the chat server gives the model one more proposal to correct (#554).
   */
  | "USER_CHOICE_NEEDED"
  | "UNKNOWN_TOOL"
  | "UNSUPPORTED_ACTION"
  | "TOKEN_CONTRACT_INVALID"
  | "SWAP_QUOTE_UNAVAILABLE"
  /** A dollar amount could not be converted: no price feed, the read failed, or its answer is unusable. */
  | "PRICE_UNAVAILABLE"
  /** The ETH/USD price is older than the app accepts. */
  | "PRICE_STALE"
  /** An ENS name could not be turned into an address: no ENS on this network, not registered, no address, or the read failed. */
  | "ENS_NOT_RESOLVED"
  // Controller lifecycle problems
  | "PROPOSAL_NOT_FOUND"
  | "INVALID_STATE"
  | "APPROVAL_MISMATCH"
  | "ACKNOWLEDGEMENT_REQUIRED"
  | "PROPOSAL_EXPIRED"
  | "DUPLICATE_EXECUTION"
  | "REVALIDATION_FAILED"
  | "TURN_BLOCKED"
  /** The user stopped the chat turn that proposed this. */
  | "TURN_STOPPED"
  /** The chat turn that proposed this failed before it ended (the model or the chat server did not answer). */
  | "TURN_FAILED"
  /** The assistant withdrew the card because the user asked it to (revoke_proposal). */
  | "WITHDRAWN_AT_REQUEST"
  /** revoke_proposal named a card that is not in the open chat. */
  | "NOT_IN_THIS_CHAT"
  | "CONFIRMATION_REQUIRED"
  /** Proposals are paused after repeated rejections until the user resumes them. */
  | "PROPOSALS_PAUSED"
  /** A first-time recipient's wait is not over yet. */
  // Wallet/provider problems
  | "NO_PROVIDER"
  | "WALLET_NOT_CONNECTED"
  | "USER_REJECTED"
  | "UNAUTHORIZED"
  | "UNSUPPORTED_METHOD"
  | "DISCONNECTED"
  | "WRONG_NETWORK"
  | "RPC_ERROR"
  /** The chat server's network relay (POST /rpc) refused or could not reach the network: Tor or the
   * proxy down, the node down, the chat server not running. The message says which and what to do. */
  | "NETWORK_RELAY"
  /** Two network nodes gave different answers to a read a payment depends on: one may be lying. */
  | "RPC_DISAGREE"
  /** The page closed or reloaded while a transfer was with the wallet; its outcome is unknown. */
  | "INTERRUPTED"
  // Batches (several payments in one transaction, EIP-5792)
  /** These proposals cannot be put together into one batch. */
  | "BATCH_INVALID"
  /** The wallet cannot send an all-or-nothing batch on this network or account. */
  | "BATCH_NOT_SUPPORTED"
  /** The user declined the wallet's smart-account upgrade that a batch needs. */
  | "BATCH_UPGRADE_REJECTED"
  /** The wallet refused this many calls in one batch. */
  | "BATCH_TOO_LARGE"
  /** A payment in the batch changed or failed its last check, so none was sent. */
  | "BATCH_MEMBER_CHANGED"
  /** The wallet sent a transaction that is not exactly the approved batch. */
  | "BATCH_MISMATCH"
  /** The wallet has not said whether the batch went through. */
  | "BATCH_STATUS_UNKNOWN"
  // MetaMask permissions (ERC-7715, packages/core/automations)
  /** MetaMask does not offer the kind of permission this request needs on this network. */
  | "PERMISSION_TYPE_NOT_OFFERED"
  /** No permission with this id was granted by the connected account. */
  | "PERMISSION_NOT_FOUND"
  /** A payment inside an automation failed the same checks a transfer must pass. */
  | "CHECKS_FAILED"
  // Limit orders (CoW Protocol order book, packages/core/limit)
  /** CoW's order book could not be reached, or its reply could not be read. */
  | "ORDER_BOOK_UNAVAILABLE"
  /** CoW's order book refused the order or the cancellation. */
  | "ORDER_REJECTED"
  /** CoW's order book returned an order that differs from the one the user signed. */
  | "ORDER_MISMATCH"
  /** No such limit order for this account. */
  | "ORDER_NOT_FOUND"
  /** The order is already filled, cancelled or expired, so it cannot be cancelled. */
  | "ORDER_NOT_CANCELLABLE"
  /** The wallet returned a signature that is not the connected account's signature of the shown order. */
  | "SIGNATURE_MISMATCH"
  | "INTERNAL"
  // Document reader problems
  | "DOCUMENT_READER_UNAVAILABLE"
  | "DOCUMENT_NOT_FOUND"
  | "DOCUMENT_REJECTED"
  | "FLAG_NOT_CONFIRMED"
  /** The chat server's Etherscan lookups (POST /explorer): not set up, a local network, or Etherscan refused or could not be reached. */
  | "EXPLORER_UNAVAILABLE"
  // MCP mode (apps/mcp): Claude Code calls the tools; the wallet page in the browser runs them
  /** No wallet page is connected to the MCP server, so the tool could not run. */
  | "WALLET_PAGE_NOT_OPEN"
  /** The wallet page did not answer in time, or was reloaded while the tool ran: the outcome is unknown. */
  | "WALLET_PAGE_TIMEOUT"
  /** VITE_NETWORK=anvil, but the local test network or its test token could not be made ready. */
  | "LOCAL_CHAIN_UNAVAILABLE"
  /** Files of the installed copy were changed since it was installed, so the server runs nothing (#67). */
  | "INSTALL_CHANGED";

export class AccessLayerError extends Error {
  readonly code: AccessLayerErrorCode;
  readonly details: readonly string[];

  constructor(code: AccessLayerErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "AccessLayerError";
    this.code = code;
    this.details = details;
  }
}

/** JSON-safe error shape returned to agents and the UI. */
export interface ErrorInfo {
  readonly code: AccessLayerErrorCode;
  readonly message: string;
  readonly details?: readonly string[];
}

export function toErrorInfo(err: unknown): ErrorInfo {
  const known = ownError(err);
  if (known) {
    return known.details.length
      ? { code: known.code, message: known.message, details: known.details }
      : { code: known.code, message: known.message };
  }
  // Do not echo arbitrary error text from unknown sources; it may contain provider internals.
  return { code: "INTERNAL", message: INTERNAL_MESSAGE };
}

export const BATCH_NOT_SUPPORTED_MESSAGE =
  "Your wallet cannot send these together from this account on this network, so nothing was sent. Send them one at a time from their cards.";
export const BATCH_STATUS_UNKNOWN_MESSAGE =
  "Your wallet has not said whether these payments went through. Check your wallet's activity list before sending any of them again.";
export const BATCH_STATUS_UNREACHABLE_MESSAGE =
  "ETHPS could not reach your wallet to ask whether these payments went through. Check that your wallet is connected and unlocked, and check its activity list before sending any of them again.";

/**
 * The app's own error, or one a library wrapped as its `cause` (viem wraps an error thrown by the
 * `fetch` it was given, e.g. the network relay's). Only AccessLayerErrors count: their text is the
 * app's. A few levels at most, so a cyclic chain cannot loop.
 */
function ownError(err: unknown): AccessLayerError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof AccessLayerError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** Shown for an error the app did not expect. Says what to do, never what the error text was. */
export const INTERNAL_MESSAGE = "Something unexpected went wrong inside ETHPS. Try again; if it keeps happening, reload the page.";

/**
 * Map an EIP-1193 provider error (https://eips.ethereum.org/EIPS/eip-1193#provider-errors) to a
 * message that says what failed and what the user can do.
 *
 * The provider's own text is only matched against known phrases, never shown or passed on: it can
 * carry a contract's revert string, which any token contract can set, and it reaches the model.
 */
export function fromProviderError(err: unknown): AccessLayerError {
  if (err instanceof AccessLayerError) return err;
  const code = typeof err === "object" && err !== null && "code" in err ? (err as { code: unknown }).code : undefined;
  switch (code) {
    case 4001:
    case "ACTION_REJECTED":
      return new AccessLayerError("USER_REJECTED", "You rejected the request in your wallet, so nothing was done. If that was a mistake, try again.");
    case 4100:
      return new AccessLayerError("UNAUTHORIZED", "Your wallet has not given this page access to your account. Unlock your wallet and connect this page, then try again.");
    case 4200:
      return new AccessLayerError("UNSUPPORTED_METHOD", "Your wallet does not support this request. Update your wallet, then try again.");
    case 4900:
    case 4901:
      return new AccessLayerError("DISCONNECTED", "Your wallet is not connected to the network. Check your internet connection and the network selected in your wallet, then try again.");
    case 4902:
      return new AccessLayerError("WRONG_NETWORK", "This network is not added in your wallet. Add it in your wallet, then try again.");
    case -32002:
      return new AccessLayerError("RPC_ERROR", "Your wallet already has a request waiting. Open your wallet, finish or close that request, then try again.");
    // EIP-5792 batch errors (wallet_sendCalls / wallet_getCallsStatus).
    case 5700:
    case 5710:
      return new AccessLayerError("BATCH_NOT_SUPPORTED", BATCH_NOT_SUPPORTED_MESSAGE);
    case 5730:
      return new AccessLayerError("BATCH_STATUS_UNKNOWN", BATCH_STATUS_UNKNOWN_MESSAGE);
    case 5740:
      return new AccessLayerError("BATCH_TOO_LARGE", "Your wallet refused this many payments in one go, so nothing was sent. Send them in smaller groups, or one at a time from their cards.");
    case 5750:
      return new AccessLayerError(
        "BATCH_UPGRADE_REJECTED",
        "MetaMask's smart account upgrade was declined or is turned off, so nothing was sent. Send the payments one at a time from their cards, or try again and accept the upgrade.",
      );
    default: {
      const text = providerText(err);
      // Some wallets report a rejection with a generic code and only say so in the text.
      if (/user (denied|rejected)|rejected by (the )?user/.test(text)) return fromProviderError({ code: 4001 });
      return new AccessLayerError("RPC_ERROR", messageForProviderText(text));
    }
  }
}

/** Every message string an EIP-1193 or ethers error may carry, lower-cased, for matching only. */
function providerText(err: unknown): string {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 3 || typeof value !== "object" || value === null) return;
    const o = value as Record<string, unknown>;
    for (const key of ["message", "shortMessage", "reason"]) {
      if (typeof o[key] === "string") parts.push(o[key] as string);
    }
    for (const key of ["data", "error", "info", "cause"]) visit(o[key], depth + 1);
  };
  visit(err, 0);
  return parts.join(" | ").slice(0, 2000).toLowerCase();
}

/** Known reasons, most specific first. Each message says what failed and how to fix it. */
const PROVIDER_REASONS: readonly (readonly [RegExp, string])[] = [
  [
    /insufficient funds/,
    "Your account does not have enough ETH to pay for this and its network fee. Add ETH to this account, or try a smaller amount.",
  ],
  // Uniswap router reasons (short codes and messages from its contracts).
  [/too little received/, "The price moved and Uniswap would pay out less than your approved minimum. Ask the assistant to propose the swap again for a fresh price."],
  [/too much requested/, "The price moved and Uniswap would need more than your approved maximum. Ask the assistant to propose the swap again for a fresh price."],
  [/transaction too old|deadline/, "The swap's time limit passed before it was included. Ask the assistant to propose the swap again."],
  [
    /\bstf\b|transfer_from_failed|transfer amount exceeds (balance|allowance)|insufficient (balance|allowance)/,
    "The token could not be taken from your account: the balance or the amount Uniswap may spend is too low. Check the token balance, approve Uniswap for at least this amount, then try again.",
  ],
  [/nonce too low|nonce has already been used|already known/, "Your wallet used a transaction number this account has already used. Reset this account's activity in your wallet (in MetaMask: Settings, Advanced, Clear activity tab data), then try again."],
  [/nonce too high/, "Your wallet numbered this transaction ahead of your account. Reset this account's activity in your wallet (in MetaMask: Settings, Advanced, Clear activity tab data), then try again."],
  [/replacement (transaction )?underpriced|replacement fee too low/, "Another transaction from this account is still waiting. Wait for it to finish, or speed it up or cancel it in your wallet, then try again."],
  [/max fee per gas less than block base fee|fee cap less than block base fee|fee too low|underpriced/, "The network fee was too low for the network right now. Try again; your wallet will set a new fee."],
  [/intrinsic gas too low|out of gas|gas required exceeds|exceeds block gas limit/, "The transaction needed more gas than it was given. Try again; if it keeps happening, the transaction would fail and should not be sent."],
  [/execution reverted|revert/, "The network ran this transaction as a test and it would fail, so it was not sent. Check the amount and your balances, then try again."],
  [/chain ?id|wrong chain|chain mismatch/, "Your wallet is on a different network than this app. Switch networks in your wallet, then try again."],
  [
    /failed to fetch|network ?error|timeout|timed out|econnrefused|could not connect|socket|rate limit|too many requests|\b50[23]\b/,
    "Could not reach the network. Check your internet connection (or that the local test chain is running), then try again.",
  ],
];

function messageForProviderText(text: string): string {
  for (const [pattern, message] of PROVIDER_REASONS) if (pattern.test(text)) return message;
  return "Your wallet or the network returned an error ETHPS does not recognise. Try again; if it keeps happening, check your wallet's activity list.";
}

/**
 * One schema problem of a tool's arguments, for the model: the argument and the rule ("expiry: Invalid enum value.
 * Expected 'hour' | 'day'"), never the value it was given (zod adds ", received '…'"), which the model wrote and,
 * with a hosted model, may be a private value put back (#317).
 */
export function argumentIssue(issue: { readonly path: readonly PropertyKey[]; readonly message: string }, max = 200): string {
  return `${issue.path.map(String).join(".") || "(root)"}: ${issue.message.replace(/, received .*$/s, "")}`.slice(0, max);
}
