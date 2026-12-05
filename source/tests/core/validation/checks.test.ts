import { describe, expect, it } from "vitest";
import type { UnsignedTransaction } from "../../../packages/core/wallet/types.js";
import type { Erc20TransferIntent, NativeTransferIntent } from "../../../packages/core/intent/transfer.js";
import { buildTransfer } from "../../../packages/core/transaction/transaction.js";
import { runOfflineChecks, runOnlineChecks, type CheckResult, type OnlineState } from "../../../packages/core/validation/checks.js";
import { validateTransfer } from "../../../packages/core/validation/validate-transfer.js";

const SENDER = "0x0000000000000000000000000000000000000A11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TOKEN = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";
const policy = { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true };
const erc20 = (over: Partial<Erc20TransferIntent> = {}): Erc20TransferIntent => ({
  schemaVersion: "1.0",
  kind: "erc20_transfer",
  chainId: 31337,
  recipient: RAHUL,
  token: TOKEN,
  amountRaw: "12500000",
  tokenTrust: "listed",
  ...over,
});
const native: NativeTransferIntent = { schemaVersion: "1.0", kind: "native_transfer", chainId: 31337, recipient: RAHUL, amountWei: "5" };
const status = (checks: readonly CheckResult[], id: string) => checks.find((c) => c.id === id)?.status;
const offline = (intent: Erc20TransferIntent, token?: { listed: boolean; maxTransferRaw?: bigint }, recipientIsTokenContract = false) =>
  runOfflineChecks(intent, policy, { configuredChainId: 31337, recipientSource: "address_book", ...(token ? { token } : {}), recipientIsTokenContract });
const LISTED = { listed: true, maxTransferRaw: 1_000_000_000n };

describe("offline checks: ERC-20 transfers", () => {
  it("passes a listed token under its cap", () => {
    const checks = offline(erc20(), LISTED);
    expect(checks.some((c) => c.status === "fail")).toBe(false);
    expect(status(checks, "schema")).toBe("pass");
    expect(status(checks, "token_trusted")).toBe("pass");
    expect(status(checks, "policy_token_limit")).toBe("pass");
    expect(status(checks, "recipient_not_token")).toBe("pass");
    // The ETH limit is not applied to a token amount.
    expect(status(checks, "policy_spending_limit")).toBeUndefined();
  });

  it("applies the cap inclusively", () => {
    expect(status(offline(erc20({ amountRaw: "1000000000" }), LISTED), "policy_token_limit")).toBe("pass");
    expect(status(offline(erc20({ amountRaw: "1000000001" }), LISTED), "policy_token_limit")).toBe("fail");
  });

  it("warns for an unlisted token and applies no cap", () => {
    const checks = offline(erc20({ tokenTrust: "unlisted", amountRaw: (10n ** 30n).toString() }), { listed: false });
    expect(status(checks, "token_trusted")).toBe("warn");
    expect(status(checks, "policy_token_limit")).toBe("skipped");
    expect(checks.some((c) => c.status === "fail")).toBe(false);
  });

  it("fails when the stored trust level disagrees with the trusted list", () => {
    expect(status(offline(erc20({ tokenTrust: "listed" }), { listed: false }), "token_trusted")).toBe("fail");
    expect(status(offline(erc20({ tokenTrust: "unlisted" }), LISTED), "token_trusted")).toBe("fail");
  });

  it("denies when the token was not checked against the list, or a listed token has no cap", () => {
    const unchecked = offline(erc20());
    expect(status(unchecked, "token_trusted")).toBe("fail");
    expect(status(unchecked, "policy_token_limit")).toBe("fail");
    expect(status(offline(erc20(), { listed: true }), "policy_token_limit")).toBe("fail");
    expect(validateTransfer(erc20(), policy).status).toBe("denied");
  });

  it("fails a zero amount", () => {
    expect(status(offline(erc20({ amountRaw: "0" }), LISTED), "amount_positive")).toBe("fail");
  });

  it("fails when the recipient is the token contract or another listed token", () => {
    expect(status(offline(erc20({ recipient: TOKEN.toLowerCase() }), LISTED), "recipient_not_token")).toBe("fail");
    expect(status(offline(erc20(), LISTED, true), "recipient_not_token")).toBe("fail");
  });

  it("keeps a native transfer's checks exactly as before", () => {
    const ids = runOfflineChecks(native, policy, { configuredChainId: 31337, recipientSource: "address_book", lookalikeContacts: [] }).map((c) => c.id);
    expect(ids).toEqual([
      "schema", "recipient_valid", "recipient_known", "recipient_lookalike", "chain_configured",
      "policy_chain_allowed", "amount_positive", "policy_spending_limit", "policy_recipient_allowlist", "approval_required",
    ]);
  });
});

describe("online checks: ERC-20 transfers", () => {
  const tx: UnsignedTransaction = buildTransfer(erc20(), SENDER);
  const state: OnlineState = { account: SENDER, walletChainId: 31337, balanceWei: 10n ** 17n, gasEstimate: 60_000n, gasPriceWei: 10n ** 9n };
  const token = { recipient: RAHUL, amountRaw: 12_500_000n, balanceRaw: 12_500_000n } as const;

  it("passes when the token balance covers the amount and ETH covers the fee", () => {
    const checks = runOnlineChecks(tx, state, token);
    expect(checks.some((c) => c.status === "fail" || c.status === "warn")).toBe(false);
    expect(status(checks, "token_contract")).toBe("pass");
    expect(status(checks, "token_balance")).toBe("pass");
    expect(status(checks, "sufficient_balance")).toBe("pass");
  });

  it("fails a low or unreadable token balance", () => {
    expect(status(runOnlineChecks(tx, state, { ...token, balanceRaw: 12_499_999n }), "token_balance")).toBe("fail");
    expect(status(runOnlineChecks(tx, state, { ...token, balanceRaw: null }), "token_balance")).toBe("fail");
  });

  it("fails when ETH does not cover the fee even though no ETH is sent", () => {
    expect(status(runOnlineChecks(tx, { ...state, balanceWei: 59_999n * 10n ** 9n }, token), "sufficient_balance")).toBe("fail");
  });

  it("fails when the token contract could not be confirmed", () => {
    expect(status(runOnlineChecks(tx, state, { ...token, contractError: "decimals differ" }), "token_contract")).toBe("fail");
  });

  it("warns about a self transfer using the token recipient, not the contract", () => {
    expect(status(runOnlineChecks(tx, state, { ...token, recipient: SENDER.toLowerCase() as `0x${string}` }), "self_transfer")).toBe("warn");
    expect(status(runOnlineChecks(tx, state, token), "self_transfer")).toBeUndefined();
  });

  it("adds no token checks to a native transfer", () => {
    const ids = runOnlineChecks(buildTransfer(native, SENDER), { ...state, gasEstimate: 21_000n }).map((c) => c.id);
    expect(ids).toEqual(["wallet_connected", "sender_matches", "wallet_chain", "gas_estimate", "sufficient_balance"]);
  });
});
