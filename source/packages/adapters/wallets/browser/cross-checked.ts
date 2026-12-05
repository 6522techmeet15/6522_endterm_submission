import { fromRlp, keccak256, type Hex } from "viem";
import { AccessLayerError } from "../../../shared/errors/errors.js";
import type { Eip1193Provider } from "./eip1193-wallet.js";

/**
 * Two-node check for the reads a payment depends on (ENS, "is this a contract?", price, balance, and whether a sent
 * payment went through). One lying node cannot fake them: both nodes are asked at the same block and must agree,
 * else AccessLayerError("RPC_DISAGREE") and the check that asked fails closed. A receipt has no block to pin: both
 * nodes must hold the same one, and a receipt only one node holds is read as not mined yet, so one node alone can never
 * settle a payment as failed (or as done) and get it paid twice (AU-006). Every other method
 * (fees, signing, sending, and the wallet's own chain ID, which the page compares with the configured
 * chain itself) goes to the primary node only, as before.
 */
const CHECKED = new Set(["eth_call", "eth_getCode", "eth_getBalance", "eth_getTransactionReceipt"]);
/** Answers that are numbers: the same value may come with or without leading zeros. */
const QUANTITIES = new Set(["eth_getBalance"]);
/** How long one pinned block is reused, so the reads of one proposal share a block and a round trip. */
const PIN_MS = 4_000;

export const RPC_DISAGREE_MESSAGE =
  "Two network nodes gave different answers about this payment, so it was stopped: one of them may be lying. Try again in a moment; if it keeps happening, change network.rpc_url in ethps.local.toml or your wallet's network.";

const disagree = (why: string) => new AccessLayerError("RPC_DISAGREE", RPC_DISAGREE_MESSAGE, [why]);

/**
 * One checked read, for the debug Network tab: the method, the block both nodes were asked at, and how it
 * was settled. "proof valid": a Merkle proof from the primary node against the state root both nodes
 * agree on; "answers agree": both nodes gave the same answer; "blocked": they disagreed (the payment check
 * fails); "failed": a node could not answer; "not checked": the second node would be the primary's own
 * (a phone wallet reads through the relay, and the light client is not ready), so it was not asked, or the
 * light client could not answer this read and the relay did, so the primary was compared with itself (#365).
 */
export type CheckReport = {
  readonly at: number;
  readonly method: string;
  readonly block: Hex | null;
  /** The address read (eth_getCode, eth_getBalance) or the contract called (eth_call). */
  readonly target?: string;
  /** eth_call only: the 4-byte function selector of the call data, which names what was read. */
  readonly selector?: string;
  readonly outcome: "proof valid" | "answers agree" | "blocked" | "failed" | "not checked";
  readonly detail?: string;
  /** Every second-node read of this check was answered by the light client (preferWhenReady's `ready`). */
  readonly verified?: boolean;
  readonly ms: number;
};

/** A second node that can say, per request, whether the light client answered it (preferWhenReady). */
type Sourced = (args: Parameters<Eip1193Provider["request"]>[0], seen?: (verified: boolean) => void) => Promise<unknown>;

/**
 * `unchecked`: true when the second node would be the primary's own, so a check would prove nothing.
 * `ownFallback`: true when the second node's fallback (what answers when the light client cannot) is the
 * primary's own node, so a read the light client did not answer proves nothing either (#365).
 */
export function crossChecked(
  primary: Eip1193Provider,
  second: Eip1193Provider,
  now: () => number = Date.now,
  onCheck?: (report: CheckReport) => void,
  unchecked: () => boolean = () => false,
  ownFallback: () => boolean = () => false,
): Eip1193Provider {
  let pin: { at: number; block: Promise<Hex> } | null = null;
  // The lower of the two heads: the other node may be a block behind, and both must know the block.
  const pinned = (): Promise<Hex> => {
    if (pin && now() - pin.at < PIN_MS) return pin.block;
    const head = (p: Eip1193Provider) => p.request({ method: "eth_blockNumber" }).then((n) => BigInt(n as string));
    const block = Promise.all([head(primary), head(second)]).then(([a, b]): Hex => `0x${(a < b ? a : b).toString(16)}`);
    const mine = { at: now(), block };
    block.catch(() => {
      if (pin === mine) pin = null; // a failed pin is not reused; a newer one is left alone
    });
    pin = mine;
    return block;
  };
  return {
    request: async (args) => {
      if (!CHECKED.has(args.method)) return primary.request(args);
      const started = Date.now();
      let block: Hex | null = null;
      let verified: boolean | undefined;
      const mine: Eip1193Provider = { request: (a) => (second.request as Sourced)(a, (v) => (verified = (verified ?? true) && v)) };
      let outcome: CheckReport["outcome"] = "answers agree";
      const [first] = args.params ?? [];
      const call = args.method === "eth_call" && first && typeof first === "object" ? (first as { to?: unknown; data?: unknown; input?: unknown }) : null;
      const target = call ? (typeof call.to === "string" ? call.to : undefined) : typeof first === "string" ? first : undefined;
      const data = call ? (typeof call.data === "string" ? call.data : typeof call.input === "string" ? call.input : undefined) : undefined;
      const selector = data && data.length >= 10 ? data.slice(0, 10).toLowerCase() : undefined;
      const report = (o: CheckReport["outcome"], detail?: string) =>
        onCheck?.({
          at: started,
          method: args.method,
          block,
          ...(target ? { target } : {}),
          ...(selector ? { selector } : {}),
          outcome: o,
          ...(detail ? { detail } : {}),
          ...(verified === undefined ? {} : { verified }),
          ms: Date.now() - started,
        });
      if (unchecked()) {
        report("not checked", "the second node is the wallet's own (the chat server's relay) until the light client is ready");
        return primary.request(args);
      }
      try {
        const answer = await check(args);
        // The light client did not answer every read of this check: the relay did, and for a phone wallet the
        // relay is the primary itself, so "answers agree" (or a proof against its own state root) proves nothing.
        if (verified !== true && ownFallback()) report("not checked", "the light client could not answer this read, so the second node was the wallet's own (the chat server's relay)");
        else report(outcome);
        return answer;
      } catch (e) {
        if (e instanceof AccessLayerError && e.code === "RPC_DISAGREE") report("blocked", `nodes disagree on ${e.details?.[0] ?? args.method}`);
        else report("failed", e instanceof Error ? e.message.slice(0, 160) : String(e));
        throw e;
      }

      async function check(a: typeof args): Promise<unknown> {
        if (a.method === "eth_getTransactionReceipt") return sameReceipt(mine, a.params ?? []);
        const [target, tag] = a.params ?? [];
        // A block number the caller chose is kept; "latest" and any other tag become one pinned number.
        block = typeof tag === "string" && /^0x[0-9a-f]+$/i.test(tag) ? (tag as Hex) : await pinned();
        if (a.method !== "eth_call") {
          const proven = await viaProof(primary, mine, target as Hex, block, a.method).catch((e: unknown) => {
            if (e instanceof AccessLayerError && e.code === "RPC_DISAGREE") throw e;
            return undefined; // no eth_getProof (a phone wallet refuses it), or no block yet: compare whole answers
          });
          if (proven !== undefined) {
            outcome = "proof valid";
            return proven;
          }
        }
        return compared(mine, a.method, [target, block]);
      }
    },
  };

  /**
   * A receipt both nodes hold, the same: block, outcome, gas and logs (their bloom covers every event, so a Transfer
   * one node made up shows too). Held by one node only: null, read again later, as before it was mined.
   */
  async function sameReceipt(other: Eip1193Provider, params: readonly unknown[]): Promise<unknown> {
    const method = "eth_getTransactionReceipt";
    const [a, b] = await Promise.all([primary.request({ method, params }), other.request({ method, params })]);
    if (a === null || a === undefined || b === null || b === undefined) return null;
    if (receiptKey(a) !== receiptKey(b)) throw disagree("eth_getTransactionReceipt (whether the payment went through)");
    return a;
  }

  async function compared(other: Eip1193Provider, method: string, params: readonly unknown[]): Promise<unknown> {
    const [a, b] = await Promise.all([primary.request({ method, params }), other.request({ method, params })]);
    if (typeof a !== "string" || typeof b !== "string" || norm(method, a) !== norm(method, b)) throw disagree(method);
    return a;
  }
}

/** Hex answers compared as values for numbers, and byte for byte (any case) for data. */
const norm = (method: string, v: string): string => (QUANTITIES.has(method) ? BigInt(v).toString(16) : v.toLowerCase());

/** What two nodes must agree on in a receipt: hashes and the bloom compared as text, numbers by value. */
function receiptKey(r: unknown): string {
  const x = (r ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : String(v));
  const quantity = (v: unknown) => (typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) ? BigInt(v).toString(16) : text(v));
  return [text(x.transactionHash), text(x.blockHash), quantity(x.blockNumber), quantity(x.status), quantity(x.gasUsed), text(x.logsBloom)].join("|");
}

const EMPTY_CODE_HASH = keccak256("0x");

/**
 * Balance or code proven with a Merkle proof (eth_getProof) from the primary node, against the block's
 * state root, which both nodes must agree on. The second node sees only the block, not the address.
 */
async function viaProof(primary: Eip1193Provider, second: Eip1193Provider, address: Hex, block: Hex, method: string): Promise<Hex> {
  const root = (p: Eip1193Provider) =>
    p.request({ method: "eth_getBlockByNumber", params: [block, false] }).then((b) => (b as { stateRoot: Hex }).stateRoot.toLowerCase());
  const [proof, rootA, rootB, code] = await Promise.all([
    primary.request({ method: "eth_getProof", params: [address, [], block] }) as Promise<{ accountProof: Hex[] }>,
    root(primary),
    root(second),
    method === "eth_getCode" ? (primary.request({ method, params: [address, block] }) as Promise<Hex>) : Promise.resolve("0x" as Hex),
  ]);
  if (rootA !== rootB) throw disagree("stateRoot");
  const account = proveAccount(rootA as Hex, address, proof.accountProof);
  if (method === "eth_getBalance") return `0x${(account?.balance ?? 0n).toString(16)}`;
  if (keccak256(code) !== (account?.codeHash ?? EMPTY_CODE_HASH)) throw disagree("code");
  return code;
}

const nibbles = (h: Hex): number[] => [...h.slice(2)].map((c) => parseInt(c, 16));

/**
 * The account at `address` in the state trie under `root` (null: proven absent), following the proof
 * from the root down. Throws RPC_DISAGREE when a node does not hash to what its parent names.
 */
export function proveAccount(root: Hex, address: Hex, proof: readonly Hex[]): { balance: bigint; codeHash: Hex } | null {
  let key = nibbles(keccak256(address));
  let expected = root.toLowerCase();
  for (const node of proof) {
    if (keccak256(node) !== expected) throw disagree("proof");
    const items = fromRlp(node, "hex") as Hex[];
    if (items.length === 17) {
      // Branch: one child per next nibble of the key ("0x": no account down this way).
      const child = items[key.shift()!]!;
      if (child === "0x") return null;
      expected = child;
      continue;
    }
    // Extension or leaf: a key fragment (hex-prefix encoded: flag 2/3 = leaf, odd flag = odd length).
    const encoded = nibbles(items[0]!);
    const leaf = encoded[0]! >= 2;
    const path = encoded.slice(encoded[0]! % 2 ? 1 : 2);
    if (key.slice(0, path.length).join() !== path.join()) return null; // another key's node: proven absent
    key = key.slice(path.length);
    if (leaf) {
      if (key.length) return null; // a leaf for a longer key than what is left: not this account
      const [, balance, , codeHash] = fromRlp(items[1]!, "hex") as Hex[];
      return { balance: balance === "0x" ? 0n : BigInt(balance!), codeHash: codeHash! };
    }
    expected = items[1]!;
  }
  throw disagree("proof ended early");
}

/**
 * `ready` once it resolves (Helios, after it has synced), `fallback` until then, if it fails to start,
 * or whenever it cannot answer. Lets the page start at once and use the light client when it can; the
 * fallback is still a second, independent node. `verified()`: the last answer came from `ready`; `request`'s
 * `seen` says it for one request (concurrent requests overwrite `verified()`). `isReady()`: it resolved.
 */
export function preferWhenReady(
  ready: Promise<Eip1193Provider>,
  fallback: Eip1193Provider,
): { readonly request: Sourced; readonly verified: () => boolean; readonly isReady: () => boolean } {
  let p: Eip1193Provider | null = null;
  let ok = false;
  ready.then((x) => (p = x)).catch(() => undefined);
  return {
    request: async (args, seen) => {
      if (p) {
        try {
          const r = await p.request(args);
          ok = true;
          seen?.(true);
          return r;
        } catch {
          // the fallback below answers
        }
      }
      ok = false;
      seen?.(false);
      return fallback.request(args);
    },
    verified: () => ok,
    isReady: () => p !== null,
  };
}

/**
 * A light client whose head is its finalized block when its latest one is too old to serve. Helios moves
 * its head only on finality updates, and Lodestar's keep the same block for minutes, so Helios refuses
 * "latest" and eth_blockNumber ("out of sync" past 60 s) while still serving any read pinned to a block it
 * has verified. A finalized head older than `maxAgeMs` is refused instead: crossChecked pins to the lower
 * of the two heads, and a payment must never read state that old (an ENS name re-pointed minutes ago), so
 * preferWhenReady's relay answers until Helios has a fresh head again.
 */
/** The head the light client serves: its latest verified block, or its finalized one when latest is too old. */
export type HeadReport = { readonly block: Hex; readonly tag: "latest" | "finalized" };

export const MAX_HEAD_AGE_MS = 120_000;

export function finalizedHead(
  lightClient: Eip1193Provider,
  onHead?: (head: HeadReport) => void,
  now: () => number = Date.now,
  maxAgeMs = MAX_HEAD_AGE_MS,
): Eip1193Provider {
  return {
    request: async (args) => {
      if (args.method !== "eth_blockNumber") return lightClient.request(args);
      try {
        const latest = (await lightClient.request(args)) as Hex;
        onHead?.({ block: latest, tag: "latest" });
        return latest;
      } catch {
        const block = (await lightClient.request({ method: "eth_getBlockByNumber", params: ["finalized", false] })) as { number?: Hex; timestamp?: Hex } | null;
        if (!block?.number) throw new Error("The light client has no finalized block yet. Wait for it to sync, then try again.");
        // error-message-ok: never shown: preferWhenReady catches it, and the relay answers
        if (!block.timestamp || now() - Number(BigInt(block.timestamp)) * 1000 > maxAgeMs) throw new Error("The light client's finalized block is too old for a payment check.");
        onHead?.({ block: block.number, tag: "finalized" });
        return block.number;
      }
    },
  };
}

/**
 * `fetch` that adds the chat server's token to requests under `prefix` (the light client's routes), keeping
 * the request's own method, headers and body; every other request is passed on untouched.
 */
export function withChatToken(fetchFn: typeof fetch, prefix: string, token: string): typeof fetch {
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(prefix)) return fetchFn(input, init);
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    headers.set("X-Chat-Token", token);
    return fetchFn(new Request(request, { headers }));
  };
}

/** A plain JSON-RPC provider over fetch (the chat server's /rpc relay). */
export function httpProvider(url: string, fetchFn: typeof fetch): Eip1193Provider {
  let id = 0;
  return {
    request: async ({ method, params = [] }) => {
      const res = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
      if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code });
      if (!("result" in body)) throw new Error(`The chat server's network relay sent no answer to ${method}. Try again; if it keeps happening, restart ETHPS (./ethps stop, then ./ethps start).`);
      return body.result;
    },
  };
}
