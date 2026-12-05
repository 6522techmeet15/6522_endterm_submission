import type { Eip1193Provider } from "./eip1193-wallet.js";
import { caip2 } from "./request-format.js";

/**
 * What the chosen wallet can do in this app, found without asking the user anything:
 * - a phone wallet's WalletConnect session lists the methods the wallet approved (exact);
 * - EIP-5792 `wallet_getCapabilities` says whether it sends several calls at once (exact when answered);
 * - every EIP-1193 wallet sends transactions; EIP-712 signing and EIP-747 token adding are
 *   standard in the wallets the app knows by id, and "unknown" for others until tried;
 * - ERC-7715 permissions are MetaMask's alone.
 * "unknown" never blocks anything: the request is tried, and a refusal comes back with a remedy.
 */
export type Support = "yes" | "no" | "unknown";

export type SupportFeature = "payments" | "swaps" | "limit_orders" | "batches" | "permissions" | "add_token";

export interface SupportItem {
  readonly feature: SupportFeature;
  readonly label: string;
  readonly support: Support;
  /** Why, or what to do instead; plain text. */
  readonly note: string;
}

export interface WalletSupport {
  /** The wallet's chain in CAIP-2 form (`eip155:11155111`), or null when it did not say. */
  readonly chain: string | null;
  readonly onAppChain: boolean;
  readonly items: readonly SupportItem[];
}

export interface SupportOptions {
  readonly account: string | null;
  readonly appChainId: number;
  readonly appChainName: string;
  /** MetaMask in this browser. */
  readonly metaMask: boolean;
  /** A wallet the app knows by its id (its standard methods can be counted on). */
  readonly known: boolean;
  /** A phone wallet's approved methods (WalletConnect session); null for a browser wallet. */
  readonly approvedMethods: readonly string[] | null;
  /** How long to wait for `wallet_getCapabilities` (a locked or phone wallet may never answer). */
  readonly timeoutMs?: number;
}

const NOT_FOUND = new Set([4200, -32601]);

async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const code = (err: unknown): unknown => (typeof err === "object" && err !== null && "code" in err ? (err as { code: unknown }).code : undefined);

async function batchSupport(provider: Eip1193Provider, o: SupportOptions, chainHex: string): Promise<Support> {
  if (o.approvedMethods && !o.approvedMethods.includes("wallet_sendCalls")) return "no";
  if (!o.account) return "unknown";
  try {
    const caps = await within(provider.request({ method: "wallet_getCapabilities", params: [o.account, [chainHex]] }), o.timeoutMs ?? 4000);
    const entry = typeof caps === "object" && caps !== null ? (caps as Record<string, unknown>)[chainHex] : undefined;
    const atomic = typeof entry === "object" && entry !== null ? (entry as { atomic?: { status?: unknown } }).atomic?.status : undefined;
    return atomic === "supported" || atomic === "ready" ? "yes" : "no";
  } catch (err) {
    return NOT_FOUND.has(code(err) as number) || (err as { code?: unknown })?.code === "UNSUPPORTED_METHOD" ? "no" : "unknown";
  }
}

export async function detectWalletSupport(provider: Eip1193Provider, o: SupportOptions): Promise<WalletSupport> {
  let chain: number | null = null;
  try {
    const raw = await within(provider.request({ method: "eth_chainId" }), o.timeoutMs ?? 4000);
    if (typeof raw === "string" && /^0x[0-9a-fA-F]+$/.test(raw)) chain = Number(BigInt(raw));
  } catch {
    chain = null;
  }
  const onAppChain = chain === o.appChainId;
  const method = (m: string, otherwise: Support): Support => (o.approvedMethods ? (o.approvedMethods.includes(m) ? "yes" : "no") : otherwise);
  const chainNote = onAppChain ? "" : ` Switch your wallet to ${o.appChainName} first.`;
  const send = method("eth_sendTransaction", "yes");
  const batches = await batchSupport(provider, o, `0x${o.appChainId.toString(16)}`);
  const sign = method("eth_signTypedData_v4", o.known ? "yes" : "unknown");
  const items: SupportItem[] = [
    { feature: "payments", label: "Send ETH and tokens", support: send, note: send === "no" ? "This wallet does not send transactions for this page." : `Standard (EIP-1193).${chainNote}` },
    { feature: "swaps", label: "Swaps", support: send, note: send === "no" ? "Needs a wallet that sends transactions." : "A standard contract call." },
    {
      feature: "limit_orders",
      label: "Limit orders",
      support: sign,
      note: sign === "no" ? "This wallet cannot sign orders (EIP-712). Use a swap instead." : sign === "unknown" ? "Needs order signing (EIP-712); tried when you place one." : "Signed with EIP-712.",
    },
    {
      feature: "batches",
      label: "Several payments in one transaction",
      support: batches,
      note: batches === "yes" ? "All or nothing (EIP-5792)." : "Payments go one at a time, each from its own card; the panic button is not available.",
    },
    {
      feature: "permissions",
      label: "Scheduled, recurring and automatic payments",
      support: o.metaMask ? "yes" : "no",
      note: o.metaMask ? "MetaMask permissions (ERC-7715)." : "These are MetaMask permissions: connect MetaMask in this browser to use them.",
    },
    {
      feature: "add_token",
      label: "Add a token to the wallet",
      support: method("wallet_watchAsset", o.known ? "yes" : "unknown"),
      note: "Otherwise add it in the wallet by its address.",
    },
  ];
  return { chain: chain === null ? null : caip2(chain), onAppChain, items };
}
