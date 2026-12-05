import { describe, expect, it } from "vitest";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { normalizeTransferProposal, type ProposalToken } from "../../../packages/core/intent/proposal.js";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TOKEN = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";
const addressBook = new AddressBook([{ name: "Rahul", address: RAHUL }]);
const LISTED: ProposalToken = { address: TOKEN, listed: true, decimals: 6 };
const UNLISTED: ProposalToken = { address: TOKEN, listed: false, decimals: 18 };
const run = (raw: unknown, token?: ProposalToken) =>
  normalizeTransferProposal(raw, { addressBook, configuredChainId: 11155111, nativeSymbol: "SepoliaETH", ...(token ? { token } : {}) });

describe("normalizeTransferProposal: ERC-20 transfers", () => {
  it("asks the caller to resolve the token before it converts the amount", () => {
    expect(run({ recipient: "Rahul", token: " USDC ", amount: "12.5" })).toEqual({ kind: "needs_token", token: "USDC" });
  });

  it("builds an erc20_transfer intent for a listed token with the list's decimals", () => {
    const out = run({ recipient: "Rahul", token: "USDC", amount: "12.5", reason: "rent" }, LISTED);
    expect(out).toEqual({
      kind: "intent",
      intent: {
        schemaVersion: "1.0",
        kind: "erc20_transfer",
        chainId: 11155111,
        recipient: RAHUL,
        token: TOKEN,
        amountRaw: "12500000",
        tokenTrust: "listed",
        reason: "rent",
      },
      recipientSource: "address_book",
      recipientName: "Rahul",
    });
  });

  it("marks a token that is not on the list as unlisted", () => {
    const out = run({ action: "transfer_erc20", recipient: RAHUL, token: TOKEN, amount: "1.5" }, UNLISTED);
    expect(out).toMatchObject({ kind: "intent", intent: { kind: "erc20_transfer", amountRaw: "1500000000000000000", tokenTrust: "unlisted" } });
  });

  it("rejects wrong field combinations", () => {
    for (const raw of [
      { recipient: "Rahul", amount: "5" }, // amount without a token
      { recipient: "Rahul", token: "USDC", amountEth: "5" },
      { recipient: "Rahul", token: "USDC", amountWei: "5" },
      { recipient: "Rahul", token: "USDC", amount: "5", amountWei: "5" },
      { action: "transfer_erc20", recipient: "Rahul", amountEth: "1" },
      { action: "transfer_eth", recipient: "Rahul", token: "USDC", amount: "1" },
      { recipient: "Rahul", token: "   ", amount: "1" },
    ]) {
      expect(run(raw, LISTED), JSON.stringify(raw)).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS" });
    }
  });

  it("rejects amounts that are not plain decimals or are too precise, without rounding", () => {
    for (const amount of ["1e3", ".5", "1,000", "-1", " 5 ", "12.1234567", ""]) {
      expect(run({ recipient: "Rahul", token: "USDC", amount }, LISTED), JSON.stringify(amount)).toMatchObject({
        kind: "invalid",
        code: "INVALID_ARGUMENTS",
      });
    }
  });

  it("treats ETH and the network's native symbol as a native transfer, with the amount in amountEth or amount", () => {
    for (const token of ["eth", "ETH", "SepoliaETH", " sepoliaeth "]) {
      for (const amount of [{ amountEth: "0.5" }, { amount: "0.5" }]) {
        expect(run({ recipient: "Rahul", token, ...amount }), `${token} ${JSON.stringify(amount)}`).toMatchObject({
          kind: "intent",
          intent: { kind: "native_transfer", amountWei: "500000000000000000" },
        });
      }
    }
  });

  // Small models put an ETH amount in the token field (#554). A call that names ETH means ETH; one that names no asset
  // is refused, never read as ETH, so a token amount whose `token` was left out never becomes ETH.
  it("reads `amount` as ETH only when the call itself names ETH", () => {
    expect(run({ action: "transfer_eth", recipient: "Rahul", amount: "0.004" })).toMatchObject({
      kind: "intent",
      intent: { kind: "native_transfer", amountWei: "4000000000000000" },
    });
    const noAsset = run({ recipient: "Rahul", amount: "0.5" });
    expect(noAsset).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS" });
    // The model is shown `amount` alone (#572): the message says to give it with its unit, not the older fields.
    if (noAsset.kind === "invalid") expect(noAsset.message).toMatch(/with its unit/);
    for (const raw of [
      { action: "transfer_eth", recipient: "Rahul", amount: "0.5", amountEth: "0.5" },
      { action: "transfer_eth", recipient: "Rahul", amount: "0.5", amountWei: "500000000000000000" },
      { action: "transfer_eth", recipient: "Rahul", amount: "0.1234567890123456789" }, // 19 decimals
      { action: "transfer_eth", recipient: "Rahul", amount: "1e3" },
    ]) {
      expect(run(raw), JSON.stringify(raw)).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS" });
    }
  });

  it("rejects a malformed amount or recipient before asking for the token", () => {
    for (const raw of [
      { recipient: "Rahul", token: "USDC", amount: "1e3" },
      { recipient: "Rahul", token: "USDC", amount: "-1" },
      { recipient: "0x1234", token: "USDC", amount: "1" },
    ]) {
      expect(run(raw), JSON.stringify(raw)).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS" });
    }
  });

  // #554: qwen3:1.7b wrote "0x..." for a contact it did not look up, and for a request that named no one.
  it("asks for the recipient when the model writes an address it does not have in full", () => {
    for (const recipient of ["0x...", "0x... (address of Asha)", "0x15d3…6A65", " 0x… "]) {
      expect(run({ action: "transfer_eth", recipient, amount: "0.01" }), recipient).toMatchObject({ kind: "clarification", missing: ["recipient"] });
    }
    // A name with dots is still a name; a whole address is still read as one.
    expect(run({ recipient: "Rahul", amountEth: "0.01" })).toMatchObject({ kind: "intent", recipientName: "Rahul" });
    expect(run({ recipient: "0x1234", amountEth: "0.01" })).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS" });
  });

  it("asks for a missing token amount or recipient instead of guessing", () => {
    expect(run({ recipient: "Rahul", token: "USDC" }, LISTED)).toMatchObject({ kind: "clarification", missing: ["amount"] });
    expect(run({ token: "USDC", amount: "5" }, LISTED)).toMatchObject({ kind: "clarification", missing: ["recipient"] });
  });

  it("does not accept trust, raw amounts, decimals or acknowledgement from the model", () => {
    for (const extra of [{ tokenTrust: "listed" }, { amountRaw: "1" }, { decimals: 0 }, { acknowledged: true }, { untrustedTokenAck: {} }]) {
      expect(run({ recipient: "Rahul", token: "USDC", amount: "1", ...extra }, UNLISTED), JSON.stringify(extra)).toMatchObject({
        kind: "invalid",
        code: "INVALID_ARGUMENTS",
      });
    }
  });

  it("rejects unsupported actions", () => {
    expect(run({ action: "approve_token", recipient: "Rahul", token: "USDC", amount: "1" }, LISTED)).toMatchObject({
      kind: "invalid",
      code: "UNSUPPORTED_ACTION",
    });
  });

  it("leaves a plain ETH proposal unchanged", () => {
    expect(run({ recipient: "Rahul", amountEth: "0.05" })).toEqual({
      kind: "intent",
      intent: { schemaVersion: "1.0", kind: "native_transfer", chainId: 11155111, recipient: RAHUL, amountWei: "50000000000000000" },
      recipientSource: "address_book",
      recipientName: "Rahul",
    });
  });
});
