import { describe, expect, it } from "vitest";
import type { UnsignedTransaction } from "../../../packages/core/wallet/types.js";
import type { Erc20TransferIntent, NativeTransferIntent } from "../../../packages/core/intent/transfer.js";
import { runOfflineChecks, runOnlineChecks, type CheckResult, type OnlineState } from "../../../packages/core/validation/checks.js";

/**
 * Failed checks are what the user reads on a blocked card. Each one must say what failed and,
 * where the user can do something, what to do. These tests pin the facts each message needs.
 */
const SENDER = "0x0000000000000000000000000000000000000A11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TUSD_ADDRESS = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";
const policy = { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true };
const native = (amountWei: string): NativeTransferIntent => ({ schemaVersion: "1.0", kind: "native_transfer", chainId: 31337, recipient: RAHUL, amountWei });
const erc20: Erc20TransferIntent = {
  schemaVersion: "1.0",
  kind: "erc20_transfer",
  chainId: 31337,
  recipient: RAHUL,
  token: TUSD_ADDRESS,
  amountRaw: "2000000000",
  tokenTrust: "listed",
};
const tx = (value: bigint): UnsignedTransaction => ({ from: SENDER, to: RAHUL, value, data: "0x", chainId: 31337 }) as UnsignedTransaction;
const state = (over: Partial<OnlineState> = {}): OnlineState => ({
  account: SENDER,
  walletChainId: 31337,
  balanceWei: 10n ** 18n,
  gasEstimate: 21_000n,
  gasPriceWei: 1_000_000_000n,
  ...over,
});
const failed = (checks: readonly CheckResult[], id: string): string => {
  const check = checks.find((c) => c.id === id);
  expect(check?.status, id).toBe("fail");
  return check!.message;
};

describe("failure messages say what failed and what to do", () => {
  it("an ETH amount over the limit names the limit", () => {
    const checks = runOfflineChecks(native((2n * 10n ** 18n).toString()), policy, { configuredChainId: 31337 });
    // The limit is the user's (Settings), shown as people write it: "1 ETH", not "1.0 ETH".
    expect(failed(checks, "policy_spending_limit")).toMatch(/\(1 ETH, set in Settings\)\. Ask again with that amount or less, or raise the limit in Settings\./);
  });

  it("a token amount over the limit names the limit in the token's units", () => {
    const checks = runOfflineChecks(erc20, policy, { configuredChainId: 31337, token: { listed: true, maxTransferRaw: 1_000_000_000n, symbol: "TUSD", decimals: 6 } });
    expect(failed(checks, "policy_token_limit")).toMatch(/\(1000\.0 TUSD\)\. Ask again/);
  });

  it("a zero amount and a bad address say how to fix them", () => {
    const checks = runOfflineChecks({ ...native("0"), recipient: "0x123" }, policy, { configuredChainId: 31337 });
    expect(failed(checks, "amount_positive")).toMatch(/above zero/);
    expect(failed(checks, "recipient_valid")).toMatch(/Check it for typos/);
  });

  it("a short balance shows what the account has and what is needed", () => {
    const checks = runOnlineChecks(tx(10n ** 18n), state({ balanceWei: 10n ** 17n }));
    expect(failed(checks, "sufficient_balance")).toMatch(/has 0\.1 ETH, but this needs about 1\.000021 ETH .* Send less or add ETH/);
  });

  it("a short token balance is shown in the token's units, with the trusted label only", () => {
    const checks = runOnlineChecks(tx(0n), state(), { recipient: RAHUL, amountRaw: 5_000_000n, balanceRaw: 1_000_000n, decimals: 6, label: "TUSD" });
    expect(failed(checks, "token_balance")).toMatch(/has 1\.0 TUSD, but this sends 5\.0 TUSD\. Send less or add tokens/);
  });

  it("a token without a trusted label never shows the contract's own symbol", () => {
    const checks = runOnlineChecks(tx(0n), state(), { recipient: RAHUL, amountRaw: 5n, balanceRaw: 1n });
    expect(failed(checks, "token_balance")).toMatch(/has 1 smallest units/);
  });

  it("a failed test run passes on the mapped reason, or says what to check", () => {
    const withReason = runOnlineChecks(tx(1n), state({ gasEstimate: null, gasEstimateError: "Could not reach the network. Try again." }));
    expect(failed(withReason, "gas_estimate")).toMatch(/did not pass\. Could not reach the network\. Try again\./);
    // The balance check then says the fee is unknown because of the test run, not that the network is down.
    expect(failed(withReason, "sufficient_balance")).toMatch(/because the test run failed/);
    const without = runOnlineChecks(tx(1n), state({ gasEstimate: null }));
    expect(failed(without, "gas_estimate")).toMatch(/Check the amount and your balances/);
  });

  it("wallet problems say what to do in MetaMask", () => {
    expect(failed(runOnlineChecks(tx(1n), state({ account: null })), "wallet_connected")).toMatch(/Connect your wallet/);
    expect(failed(runOnlineChecks(tx(1n), state({ walletChainId: 1 })), "wallet_chain")).toMatch(/Switch networks in your wallet/);
    expect(failed(runOnlineChecks(tx(1n), state({ account: RAHUL })), "sender_matches")).toMatch(/Switch back to that account/);
  });

  it("no failure message is a bare statement: each ends a sentence and is more than a few words", () => {
    const all = [
      ...runOfflineChecks({ ...native("0"), recipient: "0x0", chainId: 1 }, { allowedChainIds: [], maxNativeTransferWei: 0n, requireApproval: false, allowedRecipients: [] }, { configuredChainId: 31337 }),
      ...runOnlineChecks(tx(10n), state({ balanceWei: null, gasEstimate: null, account: RAHUL, walletChainId: 1 }), { recipient: RAHUL, amountRaw: 5n, balanceRaw: null, contractError: "Check the token address." }),
    ].filter((c) => c.status === "fail");
    expect(all.length).toBeGreaterThan(8);
    for (const c of all) {
      expect(c.message, c.id).toMatch(/[.!?]$/);
      expect(c.message.split(/\s+/).length, c.id).toBeGreaterThanOrEqual(8);
    }
  });
});
