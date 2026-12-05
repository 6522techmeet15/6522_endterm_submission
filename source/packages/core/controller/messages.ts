/**
 * Named messages the access controller shows the user: errors, warnings and the words for each state.
 * Moved out of access-controller.ts unchanged (#102). Messages still written inline there move here as
 * the rest of the controller is split up.
 */
import type { ProposalState } from "./proposal-store.js";
import type { BatchState } from "./types.js";

/**
 * What the user reads when a proposal changed while approve() or execute() was waiting on the wallet
 * or the chain: what happened in plain words, and what to do next. No internal state names.
 */
export function stateChangedMessage(now: ProposalState | undefined): string {
  const again = "Ask the assistant again if you still want to make this transaction.";
  switch (now) {
    case "cancelled":
      return `This transaction was already cancelled, so nothing was sent. ${again}`;
    case "expired":
      return `This transaction expired while it was being checked, so nothing was sent. ${again}`;
    case "invalidated":
      return `This transaction was stopped while it was being checked (the wallet, network or your request changed), so nothing was sent. ${again}`;
    case "awaiting_user_approval":
      return "This transaction is back on its card, waiting for your approval, so nothing was sent. Check the card, then approve it there if you still want it.";
    case "auto_authorised":
    case "session_signing":
      return "This transaction is being paid automatically under the permission you gave. Check its card for the result instead of approving it again.";
    case "approved":
    case "wallet_requested":
    case "submitted":
      return "This transaction was already approved and is with your wallet. Check your wallet instead of approving it again.";
    case "confirmed":
    case "reverted":
      return "This transaction was already sent. Check its card for the result.";
    case undefined:
      return `This transaction is no longer on this page, so nothing was sent. ${again}`;
    default:
      return `This transaction already finished, so nothing more was sent. ${again}`;
  }
}

export const BATCH_NOT_TEST_RUN =
  "The group could not be test-run as a whole, so it may fail, and the fee here is only a rough guess. Your wallet tests it again before you confirm; if it warns that it will fail, reject it there.";

// error-message-ok: the note on a passing allowance check, not an error
export const PAIRED_ALLOWANCE =
  "Uniswap gets permission for exactly this amount from the approval sent just before the swap, in the same transaction.";

export const PAIRED_SWAP_NOT_TESTED =
  "The swap cannot be test-run on its own before its approval exists. Your wallet tests the approval and the swap together before you confirm; if the swap would fail, neither is sent.";

export const APPROVAL_ONLY_WITH_SWAP =
  "This approval is sent only together with its swap, so Uniswap never gets permission without the swap. Use Send together on the group card, or cancel the swap.";

export const PAIR_INCOMPLETE =
  "A swap and the approval it needs must be sent in the same group, approval first. Send the group the app made for them, or cancel the swap.";

export const PAIR_PARTNER_STOPPED =
  "The other half of this swap and approval was stopped, so this was cancelled too and nothing was sent. Ask the assistant for the swap again if you still want it.";

export const BEING_SENT_NO_CANCEL =
  "This is being sent right now, so it can no longer be cancelled here. If your wallet is asking, reject it there.";

export const HELD_FOR_USER =
  "This automatic payment is waiting for your answer: it could not be paid together with the others. Choose in the approval window whether to pay them one at a time or approve each yourself.";

export const IN_A_BATCH =
  "This payment was approved as part of a group, so it is sent only with that group. Send the group from its card, or cancel the group to send this payment on its own.";

export const BATCH_BEING_SENT = "These payments are already being sent. Wait for your wallet to finish.";

export const BATCH_CHANGED_SINCE_SHOWN =
  "The payments no longer match the group card you looked at, so nothing was approved or sent. Make the group again and check the new card.";

export const BATCH_MEMBER_FAILED =
  "A payment in this group changed or failed its last check, so none of them was sent. The reasons are listed below; the other payments are back on their own cards.";

export const BATCH_TOGETHER_FAILED =
  "These payments together failed the last check before sending, so none of them was sent. The reasons are listed below; each payment is back on its own card.";

export const BATCH_SEVERAL_TRANSACTIONS =
  "Your wallet reports these payments in more than one transaction, though ETHPS asked for one. Check your wallet's activity list to see that each payment went through once.";

export const BATCH_NOT_ATOMIC =
  "Your wallet says these payments were not sent all or nothing, though ETHPS asked for that. Check your wallet's activity list to see which ones went through.";

export const BATCH_NOT_VERIFIED =
  "ETHPS could not read the sent transaction back to compare it with what you approved. Check it in your wallet's activity list.";

/** A group's state in words, for messages such as "This group is already sent". */
export const BATCH_STATE_WORDS: Readonly<Record<BatchState, string>> = {
  awaiting_user_approval: "waiting for your approval",
  approved: "approved",
  wallet_requested: "with your wallet",
  submitted: "sent",
  confirmed: "confirmed",
  reverted: "failed on chain",
  rejected_by_user: "rejected in your wallet",
  failed: "failed",
  dissolved: "ended",
};

export const PAUSED_MESSAGE =
  "Too many proposals failed safety checks, so new transfer and swap proposals are paused. Tell the user; only the user can resume them in the app.";

export const WITHDRAWN_BLOCKED_TURN =
  "Withdrawn: the chat turn that proposed this transfer was blocked by a safety check. Ask again if you still want it.";

export const WITHDRAWN_FAILED_TURN = "Withdrawn: the chat reply that proposed this transfer failed before it finished. Ask again if you still want it.";

export const WITHDRAWN_STOPPED_TURN = "Withdrawn: the chat reply that proposed this transfer was stopped. Ask again if you still want it.";

// error-message-ok: the card's final line, worded as the plan for chat cards set it; nothing is left to do
export const WITHDRAWN_AT_REQUEST = "Withdrawn by the assistant at your request. Nothing was sent.";

export const STATUS_UNAVAILABLE = "The network did not answer when ETHPS checked this transaction's status. It will check again; you do not need to do anything.";
/** Two nodes report different outcomes for a sent payment (cross-checked.ts): kept as sent, never as failed. */
export const STATUS_DISPUTED = "Two network nodes report different outcomes for this payment, so ETHPS keeps it as sent, not failed, and will check again. Look it up in a block explorer before paying it again.";

export const NOT_ADDRESS_OR_CONTACT =
  "That is not a valid Ethereum address or a saved contact. Check the address for typos, or use the contact's exact name.";

export const ACKNOWLEDGEMENT_REQUIRED =
  "This token is not on the app's trusted token list. Confirm the token on the card, then press Proceed again.";

export const TOKEN_NOT_CONFIRMED_AT_SEND =
  "The token was not confirmed on the card, so this was stopped and nothing was sent. Ask again, and confirm the token on the new card before you approve.";

export const NOT_CONNECTED = "No wallet account is connected. Connect your wallet, then try again.";

export const NOT_CONNECTED_NOTHING_SENT = "No wallet account is connected, so nothing was approved or sent. Connect your wallet, then try again.";

export const ACCOUNT_CHANGED =
  "The wallet or its account changed after this was checked, so it was stopped and nothing was sent. Ask again from the wallet and account you want to pay from.";

export const NETWORK_CHANGED =
  "Your wallet switched to another network after this was checked, so it was stopped and nothing was sent. Switch back to this app's network, then ask again.";

export const WALLET_CONTEXT_CHANGED =
  "Your wallet's account or network changed after this was checked, so it was stopped and nothing was sent. Switch back if that was a mistake, then ask again.";

export const CHANGED_SINCE_SHOWN =
  "The transaction no longer matches the card you looked at, so it was stopped and nothing was sent. Ask the assistant to propose it again and check the new card.";

export const CHANGED_SINCE_CHECKED =
  "The transaction changed after it was checked, so it was stopped and nothing was sent. Ask the assistant to propose it again.";

export const CHANGED_SINCE_APPROVAL =
  "The transaction changed after you approved it, so it was stopped and nothing was sent. Ask the assistant to propose it again and check the new card.";

export const FINAL_CHECK_FAILED = "The last check before sending failed, so this was stopped and nothing was sent. The reasons are listed below.";

export const EXPIRED = "This was not approved in time, so it expired and nothing was sent. Ask the assistant to propose it again.";

export const TOKEN_UNREADABLE =
  "Could not read the token contract. It may not be an ERC-20 token, or the network did not answer. Check the token address, then try again.";

/** A proposal's state in words, for messages such as "This is already sent". */
export const STATE_WORDS: Readonly<Record<ProposalState, string>> = {
  awaiting_user_approval: "waiting for your approval",
  approved: "approved",
  wallet_requested: "with your wallet",
  submitted: "sent",
  confirmed: "confirmed",
  reverted: "failed on chain",
  rejected_by_user: "rejected in your wallet",
  rejected_by_checks: "blocked by safety checks",
  cancelled: "cancelled",
  failed: "failed",
  invalidated: "stopped",
  expired: "expired",
  auto_authorised: "set to pay automatically",
  session_signing: "being paid automatically",
};

export const TOKEN_EVENT_MISMATCH =
  "The transaction succeeded, but the token did not report a Transfer event for exactly this sender, recipient and amount. The recipient may have received a different amount (some tokens take a fee or rebase). Check the recipient's balance.";

export const TOKEN_EVENT_UNAVAILABLE = "The transaction succeeded, but the token's Transfer event could not be verified. Check the recipient's balance.";

export const SWAP_OUTPUT_MISMATCH =
  "The swap succeeded, but the chain's events do not show at least the approved minimum reaching your account. Check your balance.";

export const SWAP_OUTPUT_UNAVAILABLE = "The swap succeeded, but the chain's events could not be checked for what reached your account. Check your balance.";

export const REVOKE_STILL_ALLOWED =
  "The transaction succeeded, but the spender still has an allowance for this token. The token may not support approve(spender, 0) as expected, or a new approval was made. Check the allowances again.";

export const REVOKE_UNVERIFIED = "The transaction succeeded, but the allowance could not be read afterwards. Check the allowances again.";
/** A card restored after the page switched networks: it was made for another chain, so it is history only. */
export const OTHER_NETWORK = "This payment was prepared on another network, before the page switched networks, so nothing was sent. Ask the assistant again on this network if you still want it.";

/** get_transaction_status by hash when the network did not answer (#354). */
export const HASH_STATUS_UNAVAILABLE = "The network did not answer when ETHPS looked up this transaction, so its status is unknown. Try again in a moment.";

/** Requests of more than one page (#410). */
export const LEFT_OUT_OF_GROUP = "You left this payment out when you approved its group, so it was not sent. Ask the assistant again if you still want it.";
export const REQUEST_STOPPED =
  "An earlier group of the same request was not sent in full, so this payment was not sent either. Ask the assistant again if you still want it.";
export const REQUEST_CANCELLED = "You cancelled the rest of this request, so this payment was not sent; groups you approved before still go out. Ask the assistant again if you still want it.";
export const REQUEST_EXPIRED = "A payment of this request expired before you approved it, so the rest of the request was cancelled and none of it was sent. Ask the assistant again if you still want it.";
