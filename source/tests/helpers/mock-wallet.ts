import type { UnsignedTransaction, WalletAdapter, WalletCapabilities } from "../../packages/core/wallet/types.js";

/** Test-only adapter. It never creates or stores a real private key. */
export class MockWallet implements WalletAdapter {
  readonly id = "mock-wallet";
  readonly signed: UnsignedTransaction[] = [];
  private readonly address: `0x${string}`;

  constructor(address: `0x${string}` = "0x0000000000000000000000000000000000000001") {
    this.address = address;
  }

  capabilities(): WalletCapabilities {
    return {
      custody: "user-controlled",
      userConfirmation: "per-transaction",
      supportsRawTransactions: true,
      supportedChainIds: [31337],
      notes: ["Mock only; no real cryptographic signature is produced."],
    };
  }

  async getAddress(): Promise<`0x${string}`> {
    return this.address;
  }

  async signTransaction(tx: UnsignedTransaction, approvedDigest: string): Promise<`0x${string}`> {
    if (!approvedDigest.startsWith("sha256:")) throw new Error("An approval digest is required.");
    if (tx.chainId !== 31337) throw new Error("Mock wallet only supports local Anvil chain 31337.");
    this.signed.push(tx);
    return "0x" as `0x${string}`; // Deliberately not a valid signed transaction.
  }
}
