import { afterEach, describe, expect, it, vi } from "vitest";
import { createCowStub, FILL_FAILED, type StubOrder } from "../../../scripts/chain/cow-orderbook-stub.js";

const WETH = "0x95bD8D42f30351685e96C62EDdc0d0613bf9a87A";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const UID = `0x${"ab".repeat(56)}`;

afterEach(() => vi.restoreAllMocks());

/** A stub whose local node refuses every transaction with its own raw text (synthetic). */
function stubWithRefusingNode() {
  const rpc = { request: async ({ method }: { method: string }) => Promise.reject(new Error(`${method}: execution reverted: 0xdeadbeef internal`)) };
  const stub = createCowStub({ rpc, settlement: ADDR, solver: ADDR, weth: WETH, tokenHolders: [] });
  const order: StubOrder = {
    uid: UID,
    owner: ADDR,
    sellToken: ADDR,
    buyToken: WETH,
    receiver: ADDR,
    sellAmount: 1n,
    buyAmount: 1n,
    validTo: 0,
    appData: "{}",
    appDataHash: `0x${"00".repeat(32)}`,
    signature: "0x",
    creationDate: new Date(0).toISOString(),
    cancelled: false,
    filledBuy: null,
  };
  stub.orders.set(UID, order);
  return stub;
}

describe("local CoW order book: /dev/fill errors (#353, #354)", () => {
  it("answers a node failure with a plain message and logs the raw one to the console", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await stubWithRefusingNode().fetch(`http://127.0.0.1/dev/fill/${UID}`, { method: "POST" });
    expect(r.status).toBe(400);
    const body = (await r.json()) as { error: string };
    expect(body.error).toBe(FILL_FAILED);
    expect(body.error).not.toContain("reverted");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("execution reverted"));
  });

  it("keeps its own plain messages, such as an unknown order", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const other = `0x${"cd".repeat(56)}`;
    const r = await stubWithRefusingNode().fetch(`http://127.0.0.1/dev/fill/${other}`, { method: "POST" });
    expect(((await r.json()) as { error: string }).error).toMatch(/does not know that order/);
  });
});
