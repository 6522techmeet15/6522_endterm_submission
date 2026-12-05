import { describe, expect, it } from "vitest";
import { NetLog, txHashes } from "@/lib/net-log";
import { outcomeOf } from "@/features/chat/lib/background-trace";

const HASH = `0x${"ab".repeat(32)}`;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("NetLog", () => {
  it("records a wallet request and looks up the receipt of the transaction it sent", async () => {
    const log = new NetLog();
    log.setEnabled(true);
    log.setReceiptLookup(async () => ({ status: "0x1", blockNumber: "0x10", gasUsed: "0x5208" }));
    const wallet = log.wrapProvider({ request: async (args: { method: string; params?: unknown }) => (void args, HASH) });
    await wallet.request({ method: "eth_sendTransaction", params: [{ to: "0x1" }] });
    await tick();
    expect(log.entries[0]).toMatchObject({ source: "Wallet", url: "eth_sendTransaction", response_body: HASH, txs: [HASH] });
    expect(log.receipts.get(HASH)).toMatchObject({ status: "0x1" });
    expect(log.background.at(-1)).toMatchObject({ source: "Receipt", state: "success", ok: true, title: expect.stringContaining("block 16 · gas 21000") });
  });

  it("logs a phone wallet (a class with private fields) under its own name, and its getters still work", async () => {
    class Phone {
      #session = true;
      get hasSession() {
        return this.#session;
      }
      async request(args: { method: string }) {
        return args.method === "eth_chainId" ? "0xaa36a7" : null;
      }
    }
    const log = new NetLog();
    log.setEnabled(true);
    const phone = log.wrapProvider(new Phone(), "Phone wallet");
    expect(phone.hasSession).toBe(true); // through a proxy as `this`, a private field would throw
    await phone.request({ method: "eth_chainId" });
    expect(log.entries[0]).toMatchObject({ source: "Wallet", service: "Phone wallet", url: "eth_chainId" });
  });

  it("names a wallet with no name given just Wallet, never MetaMask", async () => {
    const log = new NetLog();
    log.setEnabled(true);
    const wallet: { request(args: { method: string }): Promise<unknown> } = { request: async () => null };
    await log.wrapProvider(wallet).request({ method: "eth_accounts" });
    expect(log.entries[0]?.service).toBe("Wallet");
  });

  it("finds the hash a raw transaction sent through the page's fetch, in a JSON-RPC batch too", async () => {
    const log = new NetLog();
    log.setEnabled(true);
    const fetchImpl = log.wrapFetch(async () => new Response(JSON.stringify([{ id: 7, result: HASH }])));
    await fetchImpl("http://127.0.0.1:8000/rpc", { method: "POST", body: JSON.stringify([{ id: 7, method: "eth_sendRawTransaction", params: ["0x02"] }]) });
    await tick();
    await tick();
    expect(log.entries[0]?.txs).toEqual([HASH]);
  });

  it("keeps a background event only when its state changes, and nothing when debug mode is off", () => {
    const log = new NetLog();
    log.setEnabled(true);
    log.track("Limit order", "o1", "limit order", "submitted · order open", null, {});
    log.track("Limit order", "o1", "limit order", "submitted · order open", null, {});
    log.track("Limit order", "o1", "limit order", "submitted · order fulfilled", true, {});
    expect(log.background.map((e) => e.state)).toEqual(["submitted · order open", "submitted · order fulfilled"]);
    const off = new NetLog();
    off.setEnabled(false);
    off.track("Transfer", "t1", "x", "submitted", null, {});
    expect(off.background).toEqual([]);
  });

  it("reads transaction hashes from fields named for them only", () => {
    expect([...txHashes({ result: { hash: HASH }, delegationHash: `0x${"cd".repeat(32)}`, receipts: [{ transactionHash: HASH }] })]).toEqual([HASH]);
  });
});

describe("outcomeOf", () => {
  it("reads a state's name as worked, failed or still going", () => {
    expect(outcomeOf("confirmed")).toBe(true);
    expect(outcomeOf("submitted · order expired")).toBe(false);
    expect(outcomeOf("in_wallet")).toBeNull();
  });
});
