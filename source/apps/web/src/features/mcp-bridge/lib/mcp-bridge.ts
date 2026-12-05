/**
 * MCP mode, page side. The MCP server (apps/mcp/server.ts) only relays tool calls; the page runs them with
 * its own registry, so every check, card and MetaMask step is the same as in its own chat. The token
 * (`/#mcp=<token>`, fresh per server start) lives in this tab's sessionStorage, out of the address bar.
 * Calls arrive by long polling to the page's own origin: /mcp-bridge/poll and /mcp-bridge/result.
 */
import { withoutContactChoices } from "#packages/core/intent/index.js";
import type { ToolResult } from "#packages/core/tools/index.js";
import { INTERNAL_MESSAGE } from "#packages/shared/errors/errors.js";
import type { KeyValueStorage } from "../../../lib/utils.js";

export const BRIDGE_PATH = "/mcp-bridge";
export const MCP_TOKEN_KEY = "ethps.mcp.token.v1";
/** The header the server checks. Same name in apps/mcp/server.ts. */
export const TOKEN_HEADER = "X-Bridge-Token";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** The tab's token from `#mcp=<token>` or an earlier load; null: not MCP mode. */
export function takeMcpToken(hash: string, storage: KeyValueStorage | null): string | null {
  const fromUrl = /(?:^#|&)mcp=([0-9a-f]{64})(?:&|$)/.exec(hash)?.[1];
  if (fromUrl) {
    try {
      storage?.setItem(MCP_TOKEN_KEY, fromUrl);
    } catch {
      // Storage blocked: MCP mode still works until this tab reloads.
    }
    return fromUrl;
  }
  let saved: string | null = null;
  try {
    saved = storage?.getItem(MCP_TOKEN_KEY) ?? null;
  } catch {
    saved = null;
  }
  return saved !== null && TOKEN_PATTERN.test(saved) ? saved : null;
}

/** The MCP server finds the window by this title (its PAGE_TITLE), so it must differ from the normal app's. */
export const MCP_PAGE_TITLE = "ETHPS wallet · approvals";

/** Only these keys exist; anything else in `&client=` is "other", so no text from the address reaches the page. */
export type McpClient = "claude" | "claude_desktop" | "codex" | "other";
export const MCP_CLIENT_KEY = "ethps.mcp.client.v1";
/** `app`: the program the user chats in. `short`: the assistant, mid-sentence. */
export const MCP_CLIENT_NAMES: Readonly<Record<McpClient, { readonly app: string; readonly short: string }>> = {
  claude: { app: "Claude Code", short: "Claude" },
  claude_desktop: { app: "the Claude app", short: "Claude" },
  codex: { app: "Codex", short: "Codex" },
  other: { app: "your AI assistant", short: "the assistant" },
};

export function takeMcpClient(hash: string, storage: KeyValueStorage | null): McpClient {
  const fromUrl = /(?:^#|&)client=(claude|claude_desktop|codex|other)(?:&|$)/.exec(hash)?.[1] as McpClient | undefined;
  if (fromUrl) {
    try {
      storage?.setItem(MCP_CLIENT_KEY, fromUrl);
    } catch {
      // Storage blocked: the name is right until this tab reloads.
    }
    return fromUrl;
  }
  let saved: string | null = null;
  try {
    saved = storage?.getItem(MCP_CLIENT_KEY) ?? null;
  } catch {
    saved = null;
  }
  return saved === "claude" || saved === "claude_desktop" || saved === "codex" ? saved : "other";
}

/** The program's name at the start of a sentence. */
export function mcpClientTitle(client: McpClient): string {
  const { app } = MCP_CLIENT_NAMES[client];
  return app.charAt(0).toUpperCase() + app.slice(1);
}

/** replaced: a newer tab took over; stale: an earlier session's token. Both stop this tab. */
export type BridgeStatus = "connected" | "replaced" | "stale" | "unreachable";

export function bridgeStatusText(status: BridgeStatus, client: McpClient): string {
  const { app, short } = MCP_CLIENT_NAMES[client];
  switch (status) {
    case "connected":
      return `Connected to ${app}. Ask ${short} there; payments it prepares appear here for you to approve.`;
    case "replaced":
      return "Another wallet tab took over from this one. Use the newest tab, or close this one.";
    case "stale":
      return `This tab belongs to an earlier session of ${app}. Close it; ${app} opens a new one when it needs your wallet.`;
    case "unreachable":
      return `Cannot reach the wallet server of ${app}. Check that ${app} is still running; this page tries again every few seconds.`;
  }
}

export interface BridgeOptions {
  readonly token: string;
  /** Runs one tool call: the page's AgentToolRegistry.dispatch, plus what the page shows. */
  readonly dispatch: (name: string, argumentsJson: string) => Promise<ToolResult>;
  readonly onStatus: (status: BridgeStatus) => void;
  /** Origin of the MCP server; empty means this page's own origin (the normal case). */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Wait after a failed poll before trying again. */
  readonly retryMs?: number;
  /** Stops the loop (tests). */
  readonly signal?: AbortSignal;
}

interface BridgeCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

function parseCalls(body: unknown): BridgeCall[] {
  const calls = (body as { calls?: unknown } | null)?.calls;
  if (!Array.isArray(calls)) return [];
  return calls.filter(
    (c): c is BridgeCall =>
      typeof c === "object" && c !== null && typeof c.id === "string" && typeof c.name === "string" && typeof c.arguments === "string",
  );
}

/**
 * Serves tool calls until this tab is replaced or its token is stale (the returned status), or the
 * signal stops it (null). Calls run one at a time, in the order they came.
 */
export async function runMcpBridge(options: BridgeOptions): Promise<BridgeStatus | null> {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = options.baseUrl ?? "";
  const retryMs = options.retryMs ?? 3000;
  const pageId = globalThis.crypto.randomUUID();
  let last: BridgeStatus | null = null;
  const report = (status: BridgeStatus): void => {
    if (status === last) return;
    last = status;
    options.onStatus(status);
  };
  const post = (path: string, body: unknown): Promise<Response> =>
    fetchFn(`${base}${BRIDGE_PATH}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [TOKEN_HEADER]: options.token },
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  /** The final status for a response that ends this tab's part, else null. */
  const ending = (response: Response): BridgeStatus | null => (response.status === 409 ? "replaced" : response.status === 401 ? "stale" : null);
  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, retryMs));

  while (!options.signal?.aborted) {
    let response: Response;
    try {
      response = await post("poll", { pageId });
    } catch {
      if (options.signal?.aborted) break;
      report("unreachable");
      await pause();
      continue;
    }
    const end = ending(response);
    if (end) {
      report(end);
      return end;
    }
    if (!response.ok) {
      report("unreachable");
      await pause();
      continue;
    }
    report("connected");
    const calls = parseCalls(await response.json().catch(() => null));
    for (const call of calls) {
      let result: ToolResult;
      try {
        // Claude never sees contact suggestions; this page shows no buttons in MCP mode.
        result = withoutContactChoices(await options.dispatch(call.name, call.arguments));
      } catch {
        result = { ok: false, error: { code: "INTERNAL", message: INTERNAL_MESSAGE } };
      }
      try {
        const answered = await post("result", { pageId, id: call.id, result });
        const stop = ending(answered);
        if (stop) {
          report(stop);
          return stop;
        }
      } catch {
        // The server went away: its own timeout tells Claude the outcome is unknown.
      }
    }
  }
  return null;
}
