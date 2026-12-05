// "Fund my wallet" on the local chain (#329).
import { describe, expect, it } from "vitest";
import { fundOnAnvil } from "@/features/wallet/components/fund-alert";

describe("fundOnAnvil", () => {
  it("asks Anvil to set the account's balance to 100 ETH, then mines a block so the latest block holds it", async () => {
    const sent: { url: string; body: { method: string; params: string[] } }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }));
    }) as unknown as typeof fetch;
    await fundOnAnvil("http://127.0.0.1:8545", "0xabc", fake);
    expect(sent).toEqual([
      { url: "http://127.0.0.1:8545", body: { jsonrpc: "2.0", id: 1, method: "anvil_setBalance", params: ["0xabc", "0x56bc75e2d63100000"] } },
      { url: "http://127.0.0.1:8545", body: { jsonrpc: "2.0", id: 2, method: "evm_mine", params: [] } },
    ]);
  });

  it("says what to do when the chain refuses", async () => {
    const fake = (async () => new Response(JSON.stringify({ error: { message: "Method not found" } }))) as unknown as typeof fetch;
    await expect(fundOnAnvil("http://127.0.0.1:8545", "0xabc", fake)).rejects.toThrow(/Method not found.*Check that ETHPS is running/);
  });

  it("does not mine when the balance could not be set", async () => {
    const methods: string[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      methods.push(JSON.parse(String(init.body)).method);
      return new Response(JSON.stringify({ error: { message: "nope" } }));
    }) as unknown as typeof fetch;
    await expect(fundOnAnvil("http://127.0.0.1:8545", "0xabc", fake)).rejects.toThrow(/nope/);
    expect(methods).toEqual(["anvil_setBalance"]);
  });
});
