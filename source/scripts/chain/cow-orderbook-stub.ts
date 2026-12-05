/**
 * A local stand-in for CoW Protocol's order book API, for Anvil tests and demos. It speaks the same
 * routes and shapes as https://api.cow.fi (crates/orderbook/openapi.yml in cowprotocol/services) for
 * what the app uses, checks orders the way CoW does (EIP-712 signature, owner, balance, allowance,
 * expiry), and plays the solver: `fill(uid)` settles an order through the real GPv2Settlement
 * contract that `pnpm deploy:cow` deployed. Its EIP-712 code is its own (ethers only), so tests
 * cross-check the app's encoding instead of reusing it.
 *
 * Usage: `pnpm anvil`, `pnpm deploy:uniswap`, `pnpm deploy:cow`, then `pnpm cow:stub` (serves
 * http://127.0.0.1:<ports.cow_stub>, 8091 by default; the page reaches it there). Options:
 *   --auto-fill     fill every new order a few seconds after it is placed
 *   RPC_URL=...     Anvil node (default: the local chain on ethps.toml `ports.anvil`)
 * Dev route: POST /dev/fill/{uid} fills one order. Local only; it never talks to a real network.
 * It answers only the wallet pages on this computer (Host and Origin checks, see cowStubRefusal).
 *
 * Only `ethers`, Node built-ins and the settings loaders are imported, so Node can run this file directly.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAddress, Interface, keccak256, toUtf8Bytes, TypedDataEncoder, verifyTypedData } from "ethers";
import { anvilRpcUrl } from "../../packages/shared/config/local-chain.mjs";
import { loadSettings, type Settings } from "../../packages/shared/config/settings.mjs";

export interface Eip1193Like {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

const ORDER_TYPES = {
  Order: [
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "receiver", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "buyAmount", type: "uint256" },
    { name: "validTo", type: "uint32" },
    { name: "appData", type: "bytes32" },
    { name: "feeAmount", type: "uint256" },
    { name: "kind", type: "string" },
    { name: "partiallyFillable", type: "bool" },
    { name: "sellTokenBalance", type: "string" },
    { name: "buyTokenBalance", type: "string" },
  ],
};
const CANCEL_TYPES = { OrderCancellations: [{ name: "orderUids", type: "bytes[]" }] };

const iface = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function deposit() payable",
  "function filledAmount(bytes) view returns (uint256)",
  "function vaultRelayer() view returns (address)",
  "function settle(address[] tokens, uint256[] clearingPrices, (uint256 sellTokenIndex, uint256 buyTokenIndex, address receiver, uint256 sellAmount, uint256 buyAmount, uint32 validTo, bytes32 appData, uint256 feeAmount, uint256 flags, uint256 executedAmount, bytes signature)[] trades, (address target, uint256 value, bytes callData)[][3] interactions)",
]);
const MAX_UINT = 2n ** 256n - 1n;

export interface StubOrder {
  readonly uid: string;
  readonly owner: string;
  readonly sellToken: string;
  readonly buyToken: string;
  readonly receiver: string;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly validTo: number;
  readonly appData: string;
  readonly appDataHash: string;
  readonly signature: string;
  readonly creationDate: string;
  cancelled: boolean;
  filledBuy: bigint | null;
}

export interface CowStubOptions {
  readonly rpc: Eip1193Like;
  readonly settlement: string;
  /** Solver account (unlocked on Anvil) that may call `settle`. */
  readonly solver: string;
  /** WETH: the solver wraps ETH to pay out WETH. */
  readonly weth: string;
  /** Unlocked accounts that hold test tokens; the solver takes the buy token from the first with enough. */
  readonly tokenHolders: readonly string[];
  readonly autoFillMs?: number;
}

export interface CowStub {
  /** `fetch`-compatible handler, for tests that use the app's real HTTP client in-process. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  readonly orders: Map<string, StubOrder>;
  /** Plays the solver: settles the order on-chain at exactly its limit. */
  fill(uid: string): Promise<string>;
  /** Makes the next POSTs fail with this CoW error type (tests). */
  failNextPost(errorType: string | null): void;
  /** Answers the next POST with this UID instead of the real one (tests of a lying order book). */
  lieAboutNextUid(uid: string | null): void;
}

/** A fill failure whose message is written for a person; any other comes from the node or ethers. */
class FillError extends Error {}

/** The plain answer /dev/fill gives when the node or ethers failed: its raw text goes to the console only (#354). */
export const FILL_FAILED = "The local chain did not accept the fill, so the order was not filled. Check that Anvil is running and the order is still open, then try again.";

/** Logs why a fill failed, to this dev server's console (#353, #354). */
function logFillFailure(uid: string, how: string, err: unknown): void {
  console.error(`cow stub: ${how} of ${uid} failed: ${err instanceof Error ? `${err.name}: ${err.message}` : typeof err}`);
}

async function call(rpc: Eip1193Like, to: string, data: string): Promise<string> {
  return (await rpc.request({ method: "eth_call", params: [{ to, data }, "latest"] })) as string;
}

async function sendFrom(rpc: Eip1193Like, from: string, tx: { to: string; data: string; value?: bigint }): Promise<string> {
  const hash = (await rpc.request({
    method: "eth_sendTransaction",
    params: [{ from, to: tx.to, data: tx.data, ...(tx.value ? { value: `0x${tx.value.toString(16)}` } : {}) }],
  })) as string;
  for (let i = 0; i < 200; i++) {
    const r = (await rpc.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status: string } | null;
    if (r) {
      if (r.status !== "0x1") throw new FillError(`Solver transaction ${hash} failed on the local chain, so the order was not filled. Check that it is still open and funded, then try again.`);
      return hash;
    }
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new FillError(`Solver transaction ${hash} was not confirmed in time. Check that Anvil is running, then try again.`);
}

const json = (status: number, body: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export function createCowStub(o: CowStubOptions): CowStub {
  const orders = new Map<string, StubOrder>();
  let nextPostError: string | null = null;
  let nextUidLie: string | null = null;
  let domainCache: { name: string; version: string; chainId: number; verifyingContract: string } | null = null;

  async function domain() {
    if (!domainCache) {
      const chainId = Number(await o.rpc.request({ method: "eth_chainId" }));
      domainCache = { name: "Gnosis Protocol", version: "v2", chainId, verifyingContract: getAddress(o.settlement) };
    }
    return domainCache;
  }
  async function chainNow(): Promise<number> {
    const block = (await o.rpc.request({ method: "eth_getBlockByNumber", params: ["latest", false] })) as { timestamp: string };
    return Number(BigInt(block.timestamp));
  }
  async function filledAmount(uid: string): Promise<bigint> {
    const [v] = iface.decodeFunctionResult("filledAmount", await call(o.rpc, o.settlement, iface.encodeFunctionData("filledAmount", [uid]))) as unknown as [bigint];
    return v;
  }

  async function view(order: StubOrder): Promise<Record<string, unknown>> {
    const filled = await filledAmount(order.uid);
    const now = await chainNow();
    const invalidated = filled === MAX_UINT;
    let status = "open";
    if (order.cancelled || invalidated) status = "cancelled";
    else if (filled >= order.sellAmount) status = "fulfilled";
    else if (order.validTo < now) status = "expired";
    return {
      creationDate: order.creationDate,
      class: "limit",
      owner: order.owner,
      uid: order.uid,
      sellToken: order.sellToken,
      buyToken: order.buyToken,
      receiver: order.receiver,
      sellAmount: order.sellAmount.toString(),
      buyAmount: order.buyAmount.toString(),
      validTo: order.validTo,
      appData: order.appDataHash,
      feeAmount: "0",
      kind: "sell",
      partiallyFillable: false,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
      signingScheme: "eip712",
      signature: order.signature,
      executedSellAmount: status === "fulfilled" ? order.sellAmount.toString() : "0",
      executedSellAmountBeforeFees: status === "fulfilled" ? order.sellAmount.toString() : "0",
      executedBuyAmount: status === "fulfilled" ? (order.filledBuy ?? order.buyAmount).toString() : "0",
      executedFeeAmount: "0",
      invalidated: order.cancelled || invalidated,
      status,
      settlementContract: o.settlement,
    };
  }

  async function post(body: Record<string, unknown>): Promise<Response> {
    if (nextPostError) {
      const errorType = nextPostError;
      nextPostError = null;
      return json(400, { errorType, description: "stub error" });
    }
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
    if (body.kind !== "sell" || body.partiallyFillable !== false || body.signingScheme !== "eip712") {
      return json(400, { errorType: "UnsupportedOrderType", description: "only fill-or-kill eip712 sell orders in this stub" });
    }
    if (str("feeAmount") !== "0") return json(400, { errorType: "InvalidQuote", description: "fee must be zero" });
    const appDataText = str("appData");
    const appDataHash = /^0x[0-9a-fA-F]{64}$/.test(appDataText) ? appDataText.toLowerCase() : keccak256(toUtf8Bytes(appDataText));
    if (body.appDataHash !== undefined && str("appDataHash").toLowerCase() !== appDataHash) return json(400, { errorType: "AppDataHashMismatch", description: "appData hash differs" });
    let message: Record<string, unknown>;
    try {
      message = {
        sellToken: getAddress(str("sellToken")),
        buyToken: getAddress(str("buyToken")),
        receiver: getAddress(str("receiver") || "0x0000000000000000000000000000000000000000"),
        sellAmount: BigInt(str("sellAmount")),
        buyAmount: BigInt(str("buyAmount")),
        validTo: Number(body.validTo),
        appData: appDataHash,
        feeAmount: 0n,
        kind: "sell",
        partiallyFillable: false,
        sellTokenBalance: "erc20",
        buyTokenBalance: "erc20",
      };
    } catch {
      return json(422, undefined);
    }
    if ((message.sellAmount as bigint) === 0n || (message.buyAmount as bigint) === 0n) return json(400, { errorType: "ZeroAmount", description: "zero" });
    if (message.sellToken === message.buyToken) return json(400, { errorType: "SameBuyAndSellToken", description: "same" });
    const d = await domain();
    let owner: string;
    try {
      owner = getAddress(verifyTypedData(d, ORDER_TYPES, message, str("signature")));
    } catch {
      return json(400, { errorType: "InvalidSignature", description: "bad signature" });
    }
    if (body.from !== undefined && getAddress(str("from")) !== owner) return json(400, { errorType: "WrongOwner", description: "signer differs from from" });
    const now = await chainNow();
    if ((message.validTo as number) < now + 60) return json(400, { errorType: "InsufficientValidTo", description: "too soon" });
    if ((message.validTo as number) > now + 365 * 86_400) return json(400, { errorType: "ExcessiveValidTo", description: "too far" });
    const [relayer] = iface.decodeFunctionResult("vaultRelayer", await call(o.rpc, o.settlement, iface.encodeFunctionData("vaultRelayer"))) as unknown as [string];
    const [balance] = iface.decodeFunctionResult("balanceOf", await call(o.rpc, message.sellToken as string, iface.encodeFunctionData("balanceOf", [owner]))) as unknown as [bigint];
    if (balance < (message.sellAmount as bigint)) return json(400, { errorType: "InsufficientBalance", description: "balance" });
    const [allowance] = iface.decodeFunctionResult("allowance", await call(o.rpc, message.sellToken as string, iface.encodeFunctionData("allowance", [owner, relayer]))) as unknown as [bigint];
    if (allowance < (message.sellAmount as bigint)) return json(400, { errorType: "InsufficientAllowance", description: "allowance" });

    const digest = TypedDataEncoder.hash(d, ORDER_TYPES, message);
    const uid = `${digest}${owner.slice(2)}${(message.validTo as number).toString(16).padStart(8, "0")}`.toLowerCase();
    if (orders.has(uid)) return json(400, { errorType: "DuplicatedOrder", description: "duplicate" });
    orders.set(uid, {
      uid,
      owner,
      sellToken: message.sellToken as string,
      buyToken: message.buyToken as string,
      receiver: message.receiver as string,
      sellAmount: message.sellAmount as bigint,
      buyAmount: message.buyAmount as bigint,
      validTo: message.validTo as number,
      appData: appDataText,
      appDataHash,
      signature: str("signature"),
      creationDate: new Date().toISOString(),
      cancelled: false,
      filledBuy: null,
    });
    if (o.autoFillMs !== undefined) setTimeout(
        () =>
          void fill(uid).catch((err: unknown) => {
            // Without this an auto-filled order just stays open (#353). Local Anvil only, as the /dev/fill route's answer.
            console.error(`Auto-fill of order ${uid.slice(0, 10)}… failed: ${err instanceof Error ? err.message : String(err)}`);
          }),
        o.autoFillMs,
      );
    if (nextUidLie) {
      const lie = nextUidLie;
      nextUidLie = null;
      return json(201, lie);
    }
    return json(201, uid);
  }

  async function cancel(body: Record<string, unknown>): Promise<Response> {
    const uids = Array.isArray(body.orderUids) ? (body.orderUids as string[]).map((u) => String(u).toLowerCase()) : [];
    if (uids.length === 0 || body.signingScheme !== "eip712" || typeof body.signature !== "string") return json(422, undefined);
    let signer: string;
    try {
      signer = getAddress(verifyTypedData(await domain(), CANCEL_TYPES, { orderUids: uids }, body.signature));
    } catch {
      return json(400, { errorType: "InvalidSignature", description: "bad signature" });
    }
    const found = uids.map((u) => orders.get(u));
    if (found.some((x) => !x)) return json(404, undefined);
    for (const order of found as StubOrder[]) {
      if (getAddress(order.owner) !== signer) return json(400, { errorType: "WrongOwner", description: "not the owner" });
      const v = await view(order);
      if (v.status === "fulfilled") return json(400, { errorType: "OrderFullyExecuted", description: "filled" });
      if (v.status === "expired") return json(400, { errorType: "OrderExpired", description: "expired" });
      if (v.status === "cancelled") return json(400, { errorType: "AlreadyCancelled", description: "cancelled" });
    }
    for (const order of found as StubOrder[]) order.cancelled = true;
    return json(200, undefined);
  }

  async function fill(uid: string): Promise<string> {
    const order = orders.get(uid.toLowerCase());
    if (!order) throw new FillError("This local order book does not know that order. Check the order ID, then try again.");
    const pay = order.buyAmount;
    // Fund the settlement contract with the buy token, as a solver's own liquidity would.
    if (getAddress(order.buyToken) === getAddress(o.weth)) {
      await sendFrom(o.rpc, o.solver, { to: o.weth, data: iface.encodeFunctionData("deposit"), value: pay });
      await sendFrom(o.rpc, o.solver, { to: o.weth, data: iface.encodeFunctionData("transfer", [o.settlement, pay]) });
    } else {
      let funded = false;
      for (const holder of o.tokenHolders) {
        const [bal] = iface.decodeFunctionResult("balanceOf", await call(o.rpc, order.buyToken, iface.encodeFunctionData("balanceOf", [holder]))) as unknown as [bigint];
        if (bal >= pay) {
          await sendFrom(o.rpc, holder, { to: order.buyToken, data: iface.encodeFunctionData("transfer", [o.settlement, pay]) });
          funded = true;
          break;
        }
      }
      if (!funded) throw new FillError("No test account holds enough of the token the order buys, so it was not filled. Run pnpm deploy:uniswap and pnpm deploy:test-token, then try again.");
    }
    // Clearing prices at exactly the limit: sellAmount * price[sell] = buyAmount * price[buy].
    const trade = {
      sellTokenIndex: 0n,
      buyTokenIndex: 1n,
      receiver: order.receiver,
      sellAmount: order.sellAmount,
      buyAmount: order.buyAmount,
      validTo: order.validTo,
      appData: order.appDataHash,
      feeAmount: 0n,
      flags: 0n, // sell, fill-or-kill, erc20 balances, EIP-712 signature
      executedAmount: 0n,
      signature: order.signature,
    };
    const data = iface.encodeFunctionData("settle", [[order.sellToken, order.buyToken], [order.buyAmount, order.sellAmount], [trade], [[], [], []]]);
    const hash = await sendFrom(o.rpc, o.solver, { to: o.settlement, data });
    order.filledBuy = pay;
    return hash;
  }

  async function handle(method: string, url: URL, bodyText: string): Promise<Response> {
    const path = url.pathname;
    // CORS headers (which page may read the answer) are added by serveCowStub, after its checks.
    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Accept",
        },
      });
    }
    let body: Record<string, unknown> = {};
    if (bodyText) {
      try {
        body = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        return json(422, undefined);
      }
    }
    if (method === "GET" && path === "/api/v1/version") return json(200, "local-stub");
    if (method === "POST" && path === "/api/v1/orders") return post(body);
    if (method === "DELETE" && path === "/api/v1/orders") return cancel(body);
    const one = /^\/api\/v1\/orders\/(0x[0-9a-fA-F]{112})$/.exec(path);
    if (method === "GET" && one) {
      const order = orders.get((one[1] as string).toLowerCase());
      return order ? json(200, await view(order)) : json(404, { errorType: "NotFound", description: "not found" });
    }
    const account = /^\/api\/v1\/account\/(0x[0-9a-fA-F]{40})\/orders$/.exec(path);
    if (method === "GET" && account) {
      const owner = getAddress(account[1] as string);
      const list = [...orders.values()].filter((x) => getAddress(x.owner) === owner).reverse();
      return json(200, await Promise.all(list.map(view)));
    }
    const devFill = /^\/dev\/fill\/(0x[0-9a-fA-F]{112})$/.exec(path);
    if (method === "POST" && devFill) {
      try {
        return json(200, { txHash: await fill(devFill[1] as string) });
      } catch (err) {
        logFillFailure(devFill[1] as string, "/dev/fill", err);
        return json(400, { error: err instanceof FillError ? err.message : FILL_FAILED });
      }
    }
    return json(404, undefined);
  }

  return {
    orders,
    fill,
    failNextPost: (t) => void (nextPostError = t),
    lieAboutNextUid: (u) => void (nextUidLie = u),
    async fetch(input, init) {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return handle((init?.method ?? "GET").toUpperCase(), url, typeof init?.body === "string" ? init.body : "");
    },
  };
}

const GUARD_RULES = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../packages/contracts/http-guard/rules.json", import.meta.url)), "utf8"),
) as { readonly loopbackHostnames: readonly string[] };

/**
 * The wallet pages that may call the stub: web.origins, and the page on every port the web app or the MCP
 * wallet page may use (their fallbacks included), on 127.0.0.1 and localhost.
 */
export function cowStubOrigins(s: Pick<Settings, "web.origins" | "ports.web" | "fallback_ports.web" | "ports.mcp" | "fallback_ports.mcp">): string[] {
  const ports = [s["ports.web"], ...s["fallback_ports.web"], s["ports.mcp"], ...s["fallback_ports.mcp"]];
  return [...new Set([...s["web.origins"], ...ports.flatMap((p) => [`http://127.0.0.1:${p}`, `http://localhost:${p}`])])];
}

/**
 * Why a request is refused, or null. Any website the user has open can make the browser call 127.0.0.1,
 * so, like the other local servers (packages/agent/server_common/http_guard.py):
 * - the Host header must name this server by a loopback name and its port (stops DNS rebinding);
 * - a browser request (one with an Origin header) must come from one of `origins`. No Origin: curl,
 *   tests and the `/dev/fill` route by hand.
 */
export function cowStubRefusal(headers: IncomingMessage["headers"], port: number, origins: readonly string[]): "host" | "origin" | null {
  const host = String(headers.host ?? "").trim().toLowerCase();
  if (!GUARD_RULES.loopbackHostnames.some((name) => host === `${name}:${port}`)) return "host";
  if (headers.origin !== undefined && !origins.includes(headers.origin)) return "origin";
  return null;
}

/** Wraps the stub in a Node HTTP server on 127.0.0.1 that answers only `origins` (see cowStubRefusal). */
export function serveCowStub(stub: CowStub, port: number, origins: readonly string[]): ReturnType<typeof createServer> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const refused = cowStubRefusal(req.headers, port, origins);
    if (refused) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errorType: refused === "host" ? "WrongHost" : "WrongOrigin", description: "Only the wallet page on this computer may use the local order book." }));
      req.resume();
      return;
    }
    const cors: Record<string, string> = req.headers.origin ? { "Access-Control-Allow-Origin": req.headers.origin, Vary: "Origin" } : {};
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const response = await stub.fetch(`http://127.0.0.1:${port}${req.url ?? "/"}`, { method: req.method ?? "GET", body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(response.status, { ...Object.fromEntries(response.headers.entries()), ...cors });
        res.end(await response.text());
      })().catch(() => {
        res.writeHead(500);
        res.end();
      });
    });
  });
  server.listen(port, "127.0.0.1");
  return server;
}

function httpRpc(url: string): Eip1193Like {
  let id = 0;
  return {
    async request({ method, params = [] }) {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      // error-message-ok: developer script; shows the local node's own error
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    },
  };
}

/** Anvil dev accounts that hold test tokens after the deploy scripts: #8 (TDAI), #0-#2 (TUSD). */
export const ANVIL_TOKEN_HOLDERS = Object.freeze([
  "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
]);

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const settings = loadSettings();
  const rpcUrl = process.env.RPC_URL ?? anvilRpcUrl(settings["ports.anvil"]);
  const port = settings["ports.cow_stub"];
  const stub = createCowStub({
    rpc: httpRpc(rpcUrl),
    settlement: "0x261D8c5e9742e6f7f1076Fa1F560894524e19cad",
    solver: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    weth: "0x95bD8D42f30351685e96C62EDdc0d0613bf9a87A",
    tokenHolders: ANVIL_TOKEN_HOLDERS,
    ...(process.argv.includes("--auto-fill") ? { autoFillMs: 5000 } : {}),
  });
  serveCowStub(stub, port, cowStubOrigins(settings));
  console.log(`Local CoW order book on http://127.0.0.1:${port} (Anvil at ${rpcUrl}).`);
  console.log(process.argv.includes("--auto-fill") ? "New orders are filled after 5 seconds." : `Fill an order: curl -X POST http://127.0.0.1:${port}/dev/fill/<orderId>`);
}

