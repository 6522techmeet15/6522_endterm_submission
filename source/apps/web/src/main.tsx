import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/App";
import { FRAMED_MESSAGE, isFramed } from "@/lib/utils";
import { CHAT_SERVER_ORIGIN } from "@/lib/config";
import { netLog } from "@/lib/net-log";
import { traceBackground } from "@/features/chat/lib/background-trace";
import { READER_URL } from "@/features/documents/lib/documents";
import { createServices } from "@/providers/services";
import { ChatModel } from "@/features/chat/lib/chat-model";
import { Approvals } from "@/features/transfers/lib/approvals";
import { Automations } from "@/features/automations/lib/automations";
import { LimitOrders } from "@/features/limit-orders/lib/limit-orders";
import { startMcpMode } from "@/features/mcp-bridge/lib/mcp-mode";
import { ApprovalsProvider, AutomationsProvider, ChatProvider, LimitOrdersProvider, ServicesProvider } from "@/providers/services-provider";
import "@/styles.css";

// Inside another site's frame: show a notice and stop (clickjacking).
if (isFramed(window)) {
  document.body.textContent = FRAMED_MESSAGE;
  throw new Error("refused to run inside a frame");
}

const root = document.getElementById("root");
if (!root) throw new Error("The page's index.html has no #root element, so the app cannot start.");

// Debug mode only (netLog drops everything once the chat server says it is off): every request the page sends.
window.fetch = netLog.wrapFetch(window.fetch.bind(window));
netLog.name(CHAT_SERVER_ORIGIN, "Chat server");
if (READER_URL) netLog.name(READER_URL, "Document reader");

// Created once, outside React, so StrictMode's double effects never build a second controller or chat.
// Waits for the saved values on the chat server, so nothing starts from an empty copy.
async function boot(page: HTMLElement): Promise<void> {
  const services = await createServices(window);
  const chat = new ChatModel(services);
  const approvals = new Approvals(services, chat);
  const automations = new Automations(services, chat, approvals);
  const limits = new LimitOrders(services, chat, approvals, automations);
  // A request open in the wallet pins it: the user finishes it there before switching (wallet.ts).
  services.wallet.whileRequestOpen(() => approvals.busy !== null || automations.busy !== null || limits.busy !== null);
  traceBackground(services, automations, limits);
  void services.start();
  startMcpMode(services, chat);

  createRoot(page).render(
    <StrictMode>
      <ServicesProvider services={services}>
        <ChatProvider chat={chat}>
          <ApprovalsProvider approvals={approvals}>
            <AutomationsProvider automations={automations}>
              <LimitOrdersProvider limits={limits}>
                <App />
              </LimitOrdersProvider>
            </AutomationsProvider>
          </ApprovalsProvider>
        </ChatProvider>
      </ServicesProvider>
    </StrictMode>,
  );
}

void boot(root);
