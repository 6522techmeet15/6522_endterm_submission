import { PAGE } from "@/lib/config";

/**
 * The control server `ethps start` runs (scripts/ethps/control.mjs) for Settings > System. Its token is
 * made new for each run and handed only to this page's server (VITE_CONTROL_TOKEN). Empty: the page was
 * started some other way (by hand, or by an MCP client), and there is no System tab.
 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
export const CONTROL_TOKEN = env.VITE_CONTROL_TOKEN || "";
export const CONTROL_ORIGIN = `http://127.0.0.1:${PAGE["ports.control"]}`;

export interface ServiceStatus {
  readonly id: string;
  readonly name: string;
  readonly port: number;
  /** Found already running at start: ETHPS uses it but does not stop or restart it. */
  readonly reused: boolean;
  readonly healthy: boolean;
}

export interface SystemStatus {
  readonly mode: "foreground" | "background";
  readonly startedAt: string;
  readonly network: string;
  readonly networks: readonly string[];
  readonly chat: boolean;
  readonly model: { readonly provider: string; readonly name: string };
  readonly models: readonly { readonly id: string; readonly label: string }[];
  /** Whether .env has each hosted model's API key (never the key itself). */
  readonly keys: Readonly<Record<string, boolean>>;
  readonly services: readonly ServiceStatus[];
  /** With the zkapi model: where its client should be, and why it is not usable (null: it answers). */
  readonly zkapi?: { readonly url: string; readonly problem: string | null } | null;
  /** With the zkapi model: the client ETHPS installs and runs (scripts/ethps/zkapi-client.mjs). Older servers send none. */
  readonly zkapiClient?: ZkapiClient | null;
  /** The change being made now, if any. */
  readonly busy: string | null;
  readonly result: { readonly ok: boolean; readonly text: string; readonly at: string } | null;
  /** The running (or last) change's install steps, each with its latest output line (#327). Older servers send none. */
  readonly steps?: readonly SwitchStep[];
  /** True while a change installs something that Cancel can stop. */
  readonly cancellable?: boolean;
  /** Where the assistant runs: "claude", "codex", "desktop", "chat" (#327). */
  readonly uses?: readonly string[];
  /** Whether the chat page checks links and PDFs (the document reader). */
  readonly documents?: boolean;
  /** What a switch left on disk: the local model's name when a hosted model is used now. */
  readonly leftovers?: { readonly model: string | null };
  /** The Tor guide (#329): the proxy in use ("" for none; never a password), and the OS for its install steps. */
  readonly tor?: { readonly proxy: string; readonly platform: string };
  /** A service that failed: its last lines are kept in memory by `ethps start`, never in a file. */
  readonly failure: { readonly service: string; readonly name: string; readonly text: string; readonly tail: readonly string[] } | null;
  /** Start and stop events (ethps.log). */
  readonly events: readonly string[];
  /** What runs: a git clone (no version), an installed copy or an unpacked download (#163). */
  readonly version: { readonly current: string | null; readonly kind: "clone" | "installed" | "download" };
  /** The last "Check for updates" answer (scripts/ethps/release.mjs), until an update is installed. */
  readonly update: UpdateCheck | null;
  /** The private browser window (`./ethps browser`): only when a proxy (Tor) is set up. Older servers send none. */
  readonly browser?: BrowserWindow;
}

/** The zkAPI client ETHPS runs: never a credential, only where its deposit stands. */
export interface ZkapiClient {
  /** ETHPS has a build of the client for this computer (zkapi-bundle.json: Linux x86-64, and macOS once built). */
  readonly supported: boolean;
  readonly installed: boolean;
  readonly passwordSaved: boolean;
  /** It answers on `port`. */
  readonly running: boolean;
  readonly port: number;
  /** Its funding address on Sepolia, the phase of its deposit, what arrived (wei) and the deposit it waits for (gwei). */
  readonly funding: {
    readonly phase: string;
    readonly address: string;
    readonly chainId: number;
    readonly ethBalanceWei: string | null;
    readonly depositGwei: string | null;
    readonly message: string;
    /** While it waits for ETH, from the client's deposit quote: what is still to send for the deposit and its network fee (wei), and whether what arrived covers both. Null without a quote, and from older servers. */
    readonly sendWei?: string | null;
    readonly enough?: boolean | null;
  } | null;
  /** The client has not given its funding address yet: it reads the chain first, which can take half a minute. Older servers send none. */
  readonly fundingLoading?: boolean;
  /** The private deposit: open or not, and what is left of it (gwei). */
  readonly wallet: { readonly funded: boolean; readonly balanceGwei: string | null; readonly pendingSettlement: boolean } | null;
  /** With an open deposit: its withdrawal as the client reports it ("ready" when none is reserved). Older servers send none. */
  readonly withdrawal?: ZkapiWithdrawal | null;
  /** A withdrawal asked for in this page while ETHPS runs: its quote, then its progress. */
  readonly withdraw?: ZkapiWithdrawJob | null;
}

export interface ZkapiWithdrawal {
  readonly phase: string;
  readonly noteId: number;
  readonly privateGwei: string | null;
  readonly destination: string | null;
  readonly message: string;
  readonly receivedWei: string | null;
  readonly maxFeeWei: string | null;
  readonly minReceivedWei: string | null;
  readonly transaction: string | null;
}

export interface ZkapiWithdrawQuote {
  readonly id: string;
  readonly noteId: number;
  readonly destination: string;
  readonly payoutWei: string | null;
  readonly estimatedFeeWei: string | null;
  readonly maxFeeWei: string | null;
  readonly minReceivedWei: string | null;
  readonly expiresAt: number;
  readonly warnings: readonly string[];
}

export interface ZkapiWithdrawJob {
  readonly step: "quoting" | "quoted" | "withdrawing" | "done" | "failed";
  readonly quote?: ZkapiWithdrawQuote;
  readonly state?: ZkapiWithdrawal;
  readonly text: string;
}

export interface SwitchStep {
  readonly id: string;
  readonly label: string;
  readonly state: "todo" | "running" | "done" | "manual" | "failed" | "cancelled";
  readonly text: string;
  readonly line: string;
}

export interface BrowserWindow {
  readonly available: boolean;
  /** The mode its window runs in now: everything through Tor, or the one-time MetaMask setup. */
  readonly open: "tor" | "setup" | null;
  /** The last button's progress: `waiting` while it waits for a window to close. */
  readonly step: { readonly waiting: boolean; readonly ok: boolean; readonly text: string } | null;
}

export interface UpdateCheck {
  readonly ok: boolean;
  readonly latest?: string;
  /** null: it could not be checked (no gh, or not logged in). */
  readonly newer: boolean | null;
  readonly canInstall: boolean;
  /** The repository's Releases page, for downloading by hand. */
  readonly page?: string;
  readonly text: string;
}

export type ControlAction = "/browser" | "/zkapi/password" | "/zkapi/withdraw/quote" | "/zkapi/withdraw/approve" | "/zkapi/withdraw/dismiss" | "/model" | "/network" | "/restart" | "/stop" | "/update/check" | "/update/install" | "/uses" | "/cancel" | "/remove-model" | "/uninstall" | "/tor/use" | "/tor/off";
export type ControlReply = { ok: true } | { ok: false; message: string };

export interface ControlClient {
  /** Null when the control server doesn't answer (ETHPS stopped, or restarting the page). */
  status(): Promise<SystemStatus | null>;
  /** Only the zkAPI client's state (null: not the zkapi model), for the note under the chat box; undefined when the control server doesn't answer. */
  zkapi?(): Promise<ZkapiClient | null | undefined>;
  /** The Tor ports that answer now (9050, 9150), or null when the control server doesn't answer. */
  findTor?(): Promise<number[] | null>;
  send(action: ControlAction, body?: Record<string, unknown>): Promise<ControlReply>;
}

const UNREACHABLE = "ETHPS did not answer. If it was stopped, start it again from its icon or with ./ethps start.";

export function createControlClient(fetchImpl: typeof fetch = (...a) => fetch(...a), origin = CONTROL_ORIGIN, token = CONTROL_TOKEN): ControlClient {
  const headers = { "X-Control-Token": token, "Content-Type": "application/json" };
  return {
    async status() {
      try {
        const r = await fetchImpl(`${origin}/status`, { headers, cache: "no-store" });
        return r.ok ? ((await r.json()) as SystemStatus) : null;
      } catch {
        return null;
      }
    },
    async zkapi() {
      try {
        const r = await fetchImpl(`${origin}/zkapi`, { headers, cache: "no-store" });
        return r.ok ? ((await r.json()) as { zkapiClient: ZkapiClient | null }).zkapiClient : undefined;
      } catch {
        return undefined;
      }
    },
    async findTor() {
      try {
        const r = await fetchImpl(`${origin}/tor/check`, { method: "POST", headers, body: "{}" });
        return r.ok ? ((await r.json()) as { found: number[] }).found : null;
      } catch {
        return null;
      }
    },
    async send(action, body = {}) {
      try {
        const r = await fetchImpl(`${origin}${action}`, { method: "POST", headers, body: JSON.stringify(body) });
        if (r.ok) return { ok: true };
        const json = (await r.json().catch(() => ({}))) as { message?: string };
        return { ok: false, message: json.message ?? UNREACHABLE };
      } catch {
        return { ok: false, message: UNREACHABLE };
      }
    },
  };
}
