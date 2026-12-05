import { describe, expect, it, vi } from "vitest";
import { keccak256, type Hex } from "viem";
import { AccessLayerError } from "../../../shared/errors/errors.js";
import { crossChecked, finalizedHead, preferWhenReady, proveAccount, withChatToken } from "./cross-checked.js";
import fixture from "./fixtures/sepolia-ens-proof.json" with { type: "json" };
import type { Eip1193Provider } from "./eip1193-wallet.js";

/** A node that answers from a table; `lie` changes one method's answer. */
function node(head: bigint, lie: Record<string, unknown> = {}) {
  const truth: Record<string, unknown> = { eth_chainId: "0xaa36a7", eth_getCode: "0x", eth_getBalance: "0x0de0b6b3a7640000", eth_call: "0x000000000000000000000000aaaa" };
  const calls: { method: string; params?: readonly unknown[] }[] = [];
  const p: Eip1193Provider = {
    request: vi.fn(async (a: { method: string; params?: readonly unknown[] }) => {
      calls.push(a);
      if (a.method === "eth_blockNumber") return `0x${head.toString(16)}`;
      return a.method in lie ? lie[a.method] : (truth[a.method] ?? "0xfee");
    }),
  };
  return { p, calls };
}

describe("crossChecked", () => {
  it("returns the answer when both nodes agree, pinned to the lower head", async () => {
    const a = node(101n), b = node(100n);
    const w = crossChecked(a.p, b.p);
    await expect(w.request({ method: "eth_getCode", params: ["0xabc", "latest"] })).resolves.toBe("0x");
    expect(a.calls.at(-1)?.params).toEqual(["0xabc", "0x64"]);
    expect(b.calls.at(-1)?.params).toEqual(["0xabc", "0x64"]);
  });

  it.each([
    ["eth_call", "0x000000000000000000000000bbbb"], // fake ENS address / fake price
    ["eth_getCode", "0x6080"], // "it's a contract" lie
    ["eth_getBalance", "0xffffffff"],
  ])("blocks when one node lies about %s", async (method, lie) => {
    const w = crossChecked(node(5n).p, node(5n, { [method]: lie }).p);
    await expect(w.request({ method, params: [{}, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("asks only the wallet for its chain ID: a second node that is down or elsewhere never changes it (review of #282)", async () => {
    const second = node(5n, { eth_chainId: "0x1" });
    await expect(crossChecked(node(5n).p, second.p).request({ method: "eth_chainId" })).resolves.toBe("0xaa36a7");
    expect(second.calls).toEqual([]);
  });

  it("compares whole answers when the wallet refuses eth_getProof (a phone wallet), instead of failing (review of #282)", async () => {
    const phone = node(5n);
    const refusing: Eip1193Provider = { request: async (a) => { if (a.method === "eth_getProof") throw new AccessLayerError("UNSUPPORTED_METHOD", "no"); return phone.p.request(a); } };
    await expect(crossChecked(refusing, node(5n).p).request({ method: "eth_getBalance", params: ["0xabc", "latest"] })).resolves.toBe("0x0de0b6b3a7640000");
    await expect(crossChecked(refusing, node(5n, { eth_getBalance: "0x1" }).p).request({ method: "eth_getBalance", params: ["0xabc", "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("does not ask a second node that is the wallet's own, and says so (phone wallet before the light client is ready)", async () => {
    const reports: { outcome: string }[] = [];
    const second = node(5n);
    const w = crossChecked(node(5n).p, second.p, Date.now, (r) => reports.push(r), () => true);
    await expect(w.request({ method: "eth_call", params: [{}, "latest"] })).resolves.toBe("0x000000000000000000000000aaaa");
    expect(second.calls).toEqual([]);
    expect(reports.at(-1)).toMatchObject({ outcome: "not checked" });
  });

  it("says a read was not checked when the light client could not answer it and the relay is the wallet's own node (#365)", async () => {
    // A phone wallet reads through the relay; Helios is ready but refuses this read, so the relay answers both sides.
    const relayNode = node(5n, { eth_call: "0x000000000000000000000000bbbb" });
    const helios = { request: async (a: { method: string }) => { if (a.method === "eth_blockNumber") return "0x5"; throw new Error("out of sync: 219 seconds behind"); } };
    const second = preferWhenReady(Promise.resolve(helios), relayNode.p);
    await Promise.resolve();
    const reports: { outcome: string }[] = [];
    const w = crossChecked(relayNode.p, second as Eip1193Provider, Date.now, (r) => reports.push(r), () => false, () => true);
    await expect(w.request({ method: "eth_call", params: [{}, "latest"] })).resolves.toBe("0x000000000000000000000000bbbb");
    expect(reports.at(-1)).toMatchObject({ outcome: "not checked", verified: false });
  });

  it("still reports agreement when the light client answered the read, with a relay-backed wallet (#365)", async () => {
    const relayNode = node(5n);
    const second = preferWhenReady(Promise.resolve(node(5n).p), relayNode.p);
    await Promise.resolve();
    const reports: { outcome: string }[] = [];
    const w = crossChecked(relayNode.p, second as Eip1193Provider, Date.now, (r) => reports.push(r), () => false, () => true);
    await w.request({ method: "eth_call", params: [{}, "latest"] });
    expect(reports.at(-1)).toMatchObject({ outcome: "answers agree", verified: true });
  });

  it("keeps the relay as a real second node for a wallet with its own node (MetaMask), even when the light client cannot answer", async () => {
    const helios = { request: async (a: { method: string }) => { if (a.method === "eth_blockNumber") return "0x5"; throw new Error("out of sync"); } };
    const second = preferWhenReady(Promise.resolve(helios), node(5n).p);
    await Promise.resolve();
    const reports: { outcome: string }[] = [];
    const w = crossChecked(node(5n, { eth_call: "0x000000000000000000000000bbbb" }).p, second as Eip1193Provider, Date.now, (r) => reports.push(r), () => false, () => false);
    await expect(w.request({ method: "eth_call", params: [{}, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
    expect(reports.at(-1)).toMatchObject({ outcome: "blocked" });
  });

  it("compares data byte for byte: the same value with other padding is a different answer", async () => {
    const w = crossChecked(node(5n).p, node(5n, { eth_call: "0xaaaa" }).p);
    await expect(w.request({ method: "eth_call", params: [{}, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("pins any block tag, not only latest, and keeps a block number the caller chose", async () => {
    const a = node(9n), b = node(9n);
    const w = crossChecked(a.p, b.p);
    await w.request({ method: "eth_call", params: [{}, "finalized"] });
    expect(a.calls.at(-1)?.params).toEqual([{}, "0x9"]);
    await w.request({ method: "eth_call", params: [{}, "0x3"] });
    expect(b.calls.at(-1)?.params).toEqual([{}, "0x3"]);
  });

  it("treats a missing answer as a disagreement, never as agreement", async () => {
    const w = crossChecked(node(5n, { eth_call: undefined }).p, node(5n, { eth_call: undefined }).p);
    await expect(w.request({ method: "eth_call", params: [{}, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("treats the same number in different hex forms as agreement", async () => {
    const w = crossChecked(node(5n).p, node(5n, { eth_getBalance: "0x0DE0B6B3A7640000" }).p);
    await expect(w.request({ method: "eth_getBalance", params: ["0xabc", "latest"] })).resolves.toBeDefined();
  });

  it("sends other methods to the primary node only", async () => {
    const a = node(5n), b = node(5n, { eth_gasPrice: "0x1" });
    await crossChecked(a.p, b.p).request({ method: "eth_gasPrice" });
    expect(b.calls).toEqual([]);
  });

  it("fails when the second node is down instead of trusting the first alone", async () => {
    const down: Eip1193Provider = { request: async () => { throw new Error("down"); } };
    await expect(crossChecked(node(5n).p, down).request({ method: "eth_getCode", params: ["0xabc", "latest"] })).rejects.toThrow();
  });

  it("reuses one pinned block for a few seconds", async () => {
    let t = 0;
    const a = node(5n), b = node(5n);
    const w = crossChecked(a.p, b.p, () => t);
    await w.request({ method: "eth_getCode", params: ["0x1", "latest"] });
    t = 3_000;
    await w.request({ method: "eth_getCode", params: ["0x2", "latest"] });
    expect(a.calls.filter((c) => c.method === "eth_blockNumber")).toHaveLength(1);
  });

  it("follows a new block once the pin has expired: latest reads never stay on an old block", async () => {
    let t = 0;
    let head = 19n;
    const at = (p: ReturnType<typeof node>) => ({ request: (a: { method: string; params?: readonly unknown[] }) => (a.method === "eth_blockNumber" ? Promise.resolve(`0x${head.toString(16)}`) : p.p.request(a)) });
    const a = node(0n), b = node(0n);
    const w = crossChecked(at(a), at(b), () => t);
    await w.request({ method: "eth_getBalance", params: ["0x1", "latest"] });
    head = 20n;
    t = 4_000;
    await w.request({ method: "eth_getBalance", params: ["0x1", "latest"] });
    expect(a.calls.filter((c) => c.method === "eth_getBalance").map((c) => c.params?.[1])).toEqual(["0x13", "0x14"]);
  });
});

// A real Sepolia proof (the ENS registry, saved from a public node) for the Merkle check.

describe("Merkle proofs", () => {
  const { root, code, proof } = fixture as { root: Hex; code: Hex; proof: { address: Hex; accountProof: Hex[]; balance: Hex; codeHash: Hex } };
  const prover = (over: Partial<{ root: Hex; code: Hex; proof: Hex[] }> = {}) => {
    const answers: Record<string, unknown> = {
      eth_blockNumber: "0x10",
      eth_getBlockByNumber: { stateRoot: over.root ?? root },
      eth_getProof: { accountProof: over.proof ?? proof.accountProof },
      eth_getCode: over.code ?? code,
    };
    return { request: async (a: { method: string }) => answers[a.method] };
  };
  const honestHeader = { request: async (a: { method: string }) => (a.method === "eth_blockNumber" ? "0x10" : { stateRoot: root }) };

  it("proves a real account's code hash and balance", () => {
    expect(proveAccount(root, proof.address, proof.accountProof)).toEqual({ balance: BigInt(proof.balance), codeHash: proof.codeHash });
    expect(keccak256(code)).toBe(proof.codeHash);
  });

  it("rejects a proof with one byte changed", () => {
    const bad = [...proof.accountProof];
    bad[3] = `${bad[3]!.slice(0, 20)}${bad[3]![20] === "0" ? "1" : "0"}${bad[3]!.slice(21)}` as Hex;
    expect(() => proveAccount(root, proof.address, bad)).toThrow(/different answers/);
  });

  it("returns code only when it matches the proven code hash; the second node sees only the block", async () => {
    const second = { request: vi.fn(honestHeader.request) };
    await expect(crossChecked(prover(), second).request({ method: "eth_getCode", params: [proof.address, "latest"] })).resolves.toBe(code);
    expect(second.request.mock.calls.map(([a]) => a.method)).not.toContain("eth_getCode");
    await expect(crossChecked(prover({ code: "0x" }), honestHeader).request({ method: "eth_getCode", params: [proof.address, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("a balance proof that does not reach the state root both nodes agree on is RPC_DISAGREE, never a zero balance (Anvil after anvil_setBalance)", async () => {
    // Both nodes give the block's header root; the proof is for other state (Anvil: balance set without a new block).
    const headerRoot = `0x${"22".repeat(32)}` as Hex;
    const header = { request: async (a: { method: string }) => (a.method === "eth_blockNumber" ? "0x10" : { stateRoot: headerRoot }) };
    const read = crossChecked(prover({ root: headerRoot }), header).request({ method: "eth_getBalance", params: [proof.address, "latest"] });
    await expect(read).rejects.toMatchObject({ code: "RPC_DISAGREE" });
    // An empty proof proves nothing either.
    await expect(crossChecked(prover({ proof: [] }), honestHeader).request({ method: "eth_getBalance", params: [proof.address, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });

  it("blocks when the two nodes disagree on the state root", async () => {
    const fakeRoot = `0x${"11".repeat(32)}` as Hex;
    await expect(crossChecked(prover({ root: fakeRoot }), honestHeader).request({ method: "eth_getBalance", params: [proof.address, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });
});


describe("light client (Helios)", () => {
  const relay = { request: async () => "relay" };

  it("uses the fallback until the light client is ready, then the light client; a failed one never takes over", async () => {
    let done!: (p: Eip1193Provider) => void;
    const w = preferWhenReady(new Promise((r) => (done = r)), relay);
    await expect(w.request({ method: "eth_chainId" })).resolves.toBe("relay");
    done({ request: async () => "helios" });
    await Promise.resolve();
    await expect(w.request({ method: "eth_chainId" })).resolves.toBe("helios");
    expect(w.verified()).toBe(true);
    const failed = preferWhenReady(Promise.reject(new Error("no sync")), relay);
    await expect(failed.request({ method: "eth_chainId" })).resolves.toBe("relay");
    expect(failed.verified()).toBe(false);
  });

  it("falls back to the relay for a read the light client cannot answer", async () => {
    const w = preferWhenReady(Promise.resolve({ request: async () => { throw new Error("out of sync: 290 seconds behind"); } }), relay);
    await Promise.resolve();
    await expect(w.request({ method: "eth_chainId" })).resolves.toBe("relay");
    expect(w.verified()).toBe(false);
  });

  /** Helios as it behaves with Lodestar on Sepolia: "latest" refused, finalized block 0x50 served. */
  function stalledHelios(lie: Record<string, unknown> = {}, finalizedAt: Hex = `0x${Math.floor(Date.now() / 1000).toString(16)}`) {
    const n = node(0x50n, lie);
    const p: Eip1193Provider = {
      request: async (a) => {
        if (a.method === "eth_blockNumber" || (a.params ?? []).includes("latest")) throw new Error("out of sync: 219 seconds behind");
        if (a.method === "eth_getBlockByNumber" && a.params?.[0] === "finalized") return { number: "0x50", timestamp: finalizedAt };
        return n.p.request(a);
      },
    };
    return { p, calls: n.calls };
  }

  it("uses the light client's latest head while it is in sync", async () => {
    await expect(finalizedHead(node(0x99n).p).request({ method: "eth_blockNumber" })).resolves.toBe("0x99");
  });

  it("reports the finalized block as the head when the latest one is too old", async () => {
    await expect(finalizedHead(stalledHelios().p).request({ method: "eth_blockNumber" })).resolves.toBe("0x50");
  });

  it("refuses a finalized head older than two minutes, so the relay answers instead of stale state (review of #282)", async () => {
    const old = `0x${Math.floor(Date.now() / 1000 - 15 * 60).toString(16)}` as Hex;
    await expect(finalizedHead(stalledHelios({}, old).p).request({ method: "eth_blockNumber" })).rejects.toThrow(/too old/);
    const metamask = node(0x60n);
    const relayNode = node(0x60n);
    const second = preferWhenReady(Promise.resolve(finalizedHead(stalledHelios({}, old).p)), relayNode.p);
    await Promise.resolve();
    await crossChecked(metamask.p, second as Eip1193Provider).request({ method: "eth_call", params: [{ to: "0xens" }, "latest"] });
    // pinned to the relay's fresh head, not the light client's 15-minute-old finalized block
    expect(metamask.calls.at(-1)?.params).toEqual([{ to: "0xens" }, "0x60"]);
  });

  it("fails, so the relay takes over, when the light client has no finalized block yet", async () => {
    const empty: Eip1193Provider = { request: async (a) => { if (a.method === "eth_blockNumber") throw new Error("out of sync"); return null; } };
    await expect(finalizedHead(empty).request({ method: "eth_blockNumber" })).rejects.toThrow(/no finalized block/);
  });

  it("end to end with a stalled light client: reads are pinned to its finalized block on both nodes, and a lying wallet node is caught", async () => {
    const metamask = node(0x60n);
    const helios = stalledHelios();
    const second = preferWhenReady(Promise.resolve(finalizedHead(helios.p)), { request: async () => { throw new Error("the relay must not be used"); } });
    await Promise.resolve();
    const reports: { verified?: boolean }[] = [];
    const w = crossChecked(metamask.p, second as Eip1193Provider, Date.now, (r) => reports.push(r));
    await expect(w.request({ method: "eth_call", params: [{ to: "0xens" }, "latest"] })).resolves.toBe("0x000000000000000000000000aaaa");
    expect(reports.at(-1)?.verified).toBe(true);
    expect(metamask.calls.at(-1)?.params).toEqual([{ to: "0xens" }, "0x50"]);
    expect(helios.calls.at(-1)?.params).toEqual([{ to: "0xens" }, "0x50"]);
    expect(second.verified()).toBe(true);

    const lyingWallet = crossChecked(node(0x60n, { eth_call: "0x000000000000000000000000bbbb" }).p, preferWhenReady(Promise.resolve(finalizedHead(stalledHelios().p)), relay) as Eip1193Provider);
    await Promise.resolve();
    await expect(lyingWallet.request({ method: "eth_call", params: [{ to: "0xens" }, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
  });
});

describe("withChatToken (the light client's requests to the chat server)", () => {
  it("adds the token to requests under the prefix, keeping their method, headers and body; leaves others alone", async () => {
    const seen: Request[] = [];
    const f = withChatToken(async (input) => { seen.push(input as Request); return new Response("{}"); }, "http://127.0.0.1:8000/light/", "tok");
    await f(new Request("http://127.0.0.1:8000/light/execution", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"method":"eth_getProof"}' }));
    expect(seen[0]!.headers.get("X-Chat-Token")).toBe("tok");
    expect(seen[0]!.headers.get("Content-Type")).toBe("application/json");
    expect(seen[0]!.method).toBe("POST");
    await expect(seen[0]!.text()).resolves.toBe('{"method":"eth_getProof"}');
    await f("http://127.0.0.1:8000/light/consensus/eth/v1/beacon/light_client/finality_update");
    expect(seen[1]!.headers.get("X-Chat-Token")).toBe("tok");
    await f("https://elsewhere.example/x");
    expect(seen[2]).toBe("https://elsewhere.example/x");
  });
});

describe("what the Network tab shows about each check", () => {
  it("reports each checked read: its block and whether answers agreed, a node disagreed or failed", async () => {
    const reports: unknown[] = [];
    const onCheck = (r: unknown) => reports.push(r);
    await crossChecked(node(5n).p, node(5n).p, Date.now, onCheck).request({ method: "eth_call", params: [{}, "latest"] });
    expect(reports.at(-1)).toMatchObject({ method: "eth_call", block: "0x5", outcome: "answers agree" });
    await expect(crossChecked(node(5n).p, node(5n, { eth_call: "0x01" }).p, Date.now, onCheck).request({ method: "eth_call", params: [{}, "latest"] })).rejects.toMatchObject({ code: "RPC_DISAGREE" });
    expect(reports.at(-1)).toMatchObject({ method: "eth_call", outcome: "blocked", detail: "nodes disagree on eth_call" });
    const down = { request: async () => { throw new Error("the relay is down"); } };
    await expect(crossChecked(node(5n).p, down, Date.now, onCheck).request({ method: "eth_call", params: [{}, "0x5"] })).rejects.toThrow();
    expect(reports.at(-1)).toMatchObject({ outcome: "failed", detail: "the relay is down" });
    expect(reports.every((r) => typeof (r as { ms: number }).ms === "number")).toBe(true);
  });

  it("says when a read was settled by a Merkle proof", async () => {
    const { root, code, proof } = fixture as { root: Hex; code: Hex; proof: { address: Hex; accountProof: Hex[] } };
    const reports: { outcome: string }[] = [];
    const answers: Record<string, unknown> = { eth_blockNumber: "0x10", eth_getBlockByNumber: { stateRoot: root }, eth_getProof: { accountProof: proof.accountProof }, eth_getCode: code };
    const prover: Eip1193Provider = { request: async (a) => answers[a.method] };
    const header: Eip1193Provider = { request: async (a) => (a.method === "eth_blockNumber" ? "0x10" : { stateRoot: root }) };
    await crossChecked(prover, header, Date.now, (r) => reports.push(r)).request({ method: "eth_getCode", params: [proof.address, "latest"] });
    expect(reports.at(-1)).toMatchObject({ outcome: "proof valid", block: "0x10" });
  });

  it("reports the light client's head: latest while in sync, finalized when latest is too old", async () => {
    const heads: unknown[] = [];
    await finalizedHead(node(0x99n).p, (h) => heads.push(h)).request({ method: "eth_blockNumber" });
    const stalled: Eip1193Provider = { request: async (a) => { if (a.method === "eth_blockNumber") throw new Error("out of sync"); return { number: "0x50", timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` }; } };
    await finalizedHead(stalled, (h) => heads.push(h)).request({ method: "eth_blockNumber" });
    expect(heads).toEqual([{ block: "0x99", tag: "latest" }, { block: "0x50", tag: "finalized" }]);
  });
});

describe("what each check asked about (the Network tab's What column)", () => {
  it("records the address read and, for a contract read, its function selector", async () => {
    const reports: Record<string, unknown>[] = [];
    const w = crossChecked(node(5n).p, node(5n).p, Date.now, (r) => reports.push(r));
    await w.request({ method: "eth_call", params: [{ to: "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e", data: "0x0178b8bf" + "ab".repeat(32) }, "latest"] });
    expect(reports.at(-1)).toMatchObject({ target: "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e", selector: "0x0178b8bf" });
    await w.request({ method: "eth_getCode", params: ["0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "latest"] });
    expect(reports.at(-1)).toMatchObject({ target: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" });
    expect(reports.at(-1)).not.toHaveProperty("selector");
  });
});
