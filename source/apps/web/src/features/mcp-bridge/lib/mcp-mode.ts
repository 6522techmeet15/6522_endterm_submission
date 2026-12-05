import type { ToolResult } from "#packages/core/tools/index.js";
import type { ChatModel } from "@/features/chat/lib/chat-model";
import type { Services } from "@/providers/services";
import { bridgeStatusText, MCP_PAGE_TITLE, mcpClientTitle, runMcpBridge } from "./mcp-bridge";

/** Put in front of the tab title while a new card waits for the user. */
const ATTENTION = "● ";

/** Runs one of Claude's tool calls with this page's registry; the access layer's warnings show here too. */
export function mcpDispatcher(services: Services, chat: ChatModel, onProposal: () => void) {
  return async (name: string, args: string): Promise<ToolResult> => {
    const registry = services.core.registry;
    if (!registry) {
      return {
        ok: false,
        error: { code: "NO_PROVIDER", message: "Your wallet was not found in the browser that has the wallet page open. Install or enable your wallet there, then reload the page." },
      };
    }
    const result = await registry.dispatch(name, args);
    chat.showToolWarnings(name, result);
    if (result.ok && name.startsWith("propose_")) onProposal();
    return result;
  };
}

/**
 * MCP mode: Claude Code (or another client) chats with the user and calls this page's tools through the
 * MCP server. Cards open here as in the page's own chat. A page cannot bring its own tab to the front;
 * a click on a system notification can, and the tab title shows a dot until the user comes back.
 */
export function startMcpMode(services: Services, chat: ChatModel, win: Window = window): void {
  const mcp = services.mcp;
  if (!mcp) return;
  const doc = win.document;
  doc.title = MCP_PAGE_TITLE;
  // Browsers ask for notification permission only after a click; the user clicks here to connect MetaMask anyway.
  if (typeof Notification !== "undefined" && Notification.permission === "default") {
    doc.addEventListener("click", () => void Notification.requestPermission().catch(() => undefined), { once: true });
  }
  win.addEventListener("focus", () => {
    if (doc.title.startsWith(ATTENTION)) doc.title = doc.title.slice(ATTENTION.length);
  });
  const callForAttention = () => {
    if (doc.visibilityState === "visible" && doc.hasFocus()) return;
    if (!doc.title.startsWith(ATTENTION)) doc.title = ATTENTION + doc.title;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const note = new Notification("Payment waiting for your approval", { body: `${mcpClientTitle(mcp.client)} prepared a payment. Click to open the wallet page and review it.`, tag: "ethps-mcp-card" });
      note.onclick = () => {
        win.focus();
        note.close();
      };
    } catch {
      // Notifications blocked by the browser or the system: the title dot is still there.
    }
  };
  void runMcpBridge({
    token: mcp.token,
    fetch: services.fetch,
    dispatch: mcpDispatcher(services, chat, callForAttention),
    onStatus: (status) => chat.setStatus(bridgeStatusText(status, mcp.client)),
  });
}
