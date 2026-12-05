/** cross-checked.ts: the receipt of a sent payment needs both nodes (AU-006); other reads as before. */
import { describe, expect, it } from "vitest";
import { crossChecked } from "../../../../packages/adapters/wallets/browser/cross-checked.js";
import type { Eip1193Provider } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";

const HASH = `0x${"ab".repeat(32)}`;
const BLOCK = `0x${"cd".repeat(32)}`;
const BLOOM = `0x${"00".repeat(256)}`;
const receipt = (over: Record<string, unknown> = {}) => ({ transactionHash: HASH, blockHash: BLOCK, blockNumber: "0x7", status: "0x1", gasUsed: "0x5208", logsBloom: BLOOM, ...over });

/** A node that answers receipts with `answer` and counts what it was asked. */
function node(answer: unknown) {
  const asked: string[] = [];
  const provider: Eip1193Provider = {
    request: async ({ method }) => {
      asked.push(method);
      if (method === "eth_getTransactionReceipt") return answer;
      if (method === "eth_chainId") return "0x1";
      throw new Error(`not expected: ${method}`);
    },
  };
  return { provider, asked };
}

const read = (p: Eip1193Provider) => p.request({ method: "eth_getTransactionReceipt", params: [HASH] });

describe("crossChecked: receipts", () => {
  it("both nodes hold the same receipt: it is returned", async () => {
    await expect(read(crossChecked(node(receipt()).provider, node(receipt()).provider))).resolves.toEqual(receipt());
  });

  it("the same receipt written differently (leading zeros, letter case) still agrees", async () => {
    const other = receipt({ blockNumber: "0x07", blockHash: BLOCK.toUpperCase().replace("0X", "0x"), gasUsed: "0x05208" });
    await expect(read(crossChecked(node(receipt()).provider, node(other).provider))).resolves.toEqual(receipt());
  });

  it("one node says reverted, the other success: RPC_DISAGREE, never a settled failure", async () => {
    await expect(read(crossChecked(node(receipt({ status: "0x0" })).provider, node(receipt()).provider))).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("a log one node made up (a different bloom) is a disagreement", async () => {
    const madeUp = receipt({ logsBloom: `0x${"00".repeat(255)}01` });
    await expect(read(crossChecked(node(madeUp).provider, node(receipt()).provider))).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("different blocks are a disagreement", async () => {
    await expect(read(crossChecked(node(receipt()).provider, node(receipt({ blockHash: `0x${"ee".repeat(32)}` })).provider))).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("a receipt only one node holds is not settled: null, read again later", async () => {
    await expect(read(crossChecked(node(receipt({ status: "0x0" })).provider, node(null).provider))).resolves.toBeNull();
    await expect(read(crossChecked(node(null).provider, node(receipt()).provider))).resolves.toBeNull();
  });

  it("when the second node would be the primary's own (unchecked), only the primary is asked, as for other reads", async () => {
    const second = node(receipt({ status: "0x0" }));
    await expect(read(crossChecked(node(receipt()).provider, second.provider, Date.now, undefined, () => true))).resolves.toEqual(receipt());
    expect(second.asked).toEqual([]);
  });

  it("control: a method that is not checked goes to the primary only", async () => {
    const second = node(null);
    await expect(crossChecked(node(null).provider, second.provider).request({ method: "eth_chainId" })).resolves.toBe("0x1");
    expect(second.asked).toEqual([]);
  });
});
