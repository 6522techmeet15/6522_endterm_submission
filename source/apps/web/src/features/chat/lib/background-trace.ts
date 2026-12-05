import { CHAT_TOKEN } from "@/lib/config";
import { netLog } from "@/lib/net-log";
import type { Automations } from "@/features/automations/lib/automations";
import type { LimitOrders } from "@/features/limit-orders/lib/limit-orders";
import { APP_RPC_URL, relayFetch } from "@/features/transfers/lib/automation";
import type { Services } from "@/providers/services";

/** true: it worked; false: it failed or was refused; null: still going (from a state's name). */
export function outcomeOf(state: string): boolean | null {
  if (/confirm|done|fill|execut|success|complete|paid|active|granted/i.test(state)) return true;
  if (/fail|reject|expire|cancel|error|refus|revert|revoked|denied|stopp/i.test(state)) return false;
  return null;
}

const TONE = { positive: true, negative: false, caution: null } as const;

/**
 * Debug mode only: records in the Agent communication tab's Background view what runs outside a chat turn
 * (each a change of state, not every check): the schedules MetaMask lists, Pay now and revoke results,
 * MetaMask requests (batches, permissions), limit orders, transfers after they were sent, and the
 * on-chain receipt of every transaction, read from the app's own node.
 */
export function traceBackground(services: Services, automations: Automations, limits: LimitOrders): void {
  netLog.setReceiptLookup(async (hash) => {
    if (!APP_RPC_URL) return null;
    const response = await relayFetch(CHAT_TOKEN, netLog.rawFetch)(APP_RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] }),
    });
    const body = (await response.json()) as { result?: Record<string, unknown> | null };
    return body.result ?? null;
  });

  const scanAutomations = () => {
    if (!netLog.enabled) return;
    const list = automations.schedules.list?.schedules ?? [];
    for (const s of list) netLog.track("Schedule", s.permissionId, s.title, s.status, outcomeOf(s.status), s);
    for (const [id, note] of automations.schedules.notes) {
      const s = list.find((x) => x.permissionId.toLowerCase() === id);
      netLog.track(automations.revoking(id as `0x${string}`) ? "Revoke" : "Pay now", id, s?.title ?? id, note.text, TONE[note.tone], { result: note, schedule: s ?? null });
    }
    for (const r of automations.service?.requests() ?? []) netLog.track("Wallet request", r.requestId, `${r.request.method}: ${r.title}`, r.state, outcomeOf(r.state), r);
  };
  const scanLimits = () => {
    if (!netLog.enabled) return;
    for (const r of limits.records()) {
      // The order book's own status (open, fulfilled, expired…) changes after the card's state does.
      const book = "order" in r && r.order ? ` · order ${r.order.status}` : "";
      netLog.track("Limit order", r.id, r.kind.replace(/_/g, " "), `${r.state}${book}`, outcomeOf(`${r.state}${book}`), r);
    }
  };
  const scanTransfers = () => {
    if (!netLog.enabled) return;
    for (const r of services.core.controller?.listReviews() ?? [])
      netLog.track("Transfer", r.proposalId, `${r.kind.replace(/_/g, " ")} to ${r.recipientName ?? r.recipient}`, r.state, outcomeOf(r.state), r);
  };
  automations.changes.subscribe(scanAutomations);
  limits.changes.subscribe(scanLimits);
  services.core.changes.subscribe(scanTransfers);
  // What already exists when debug mode turns on is recorded once, as the starting state.
  services.debug.changes.subscribe(() => {
    scanAutomations();
    scanLimits();
    scanTransfers();
  });
}
