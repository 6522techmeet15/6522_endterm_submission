import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { Changes } from "@/lib/utils";
import type { ChatModel } from "@/features/chat/lib/chat-model";
import type { Approvals } from "@/features/transfers/lib/approvals";
import type { Automations } from "@/features/automations/lib/automations";
import type { LimitOrders } from "@/features/limit-orders/lib/limit-orders";
import type { Services } from "./services";

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider({ services, children }: { services: Services; children: ReactNode }) {
  return <ServicesContext value={services}>{children}</ServicesContext>;
}

/** The services, or null outside ServicesProvider (a component that works without them). */
export function useServicesIfAny(): Services | null {
  return useContext(ServicesContext);
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("useServices() was called outside ServicesProvider. Wrap the app in <ServicesProvider>.");
  return services;
}

/** The services, or null outside ServicesProvider (a card shown on its own, as in the building-block gallery). */
export function useOptionalServices(): Services | null {
  return useContext(ServicesContext);
}

/** Re-renders when `changes` fires; returns its version, for effects that should re-run then. */
export function useChanges(changes: Changes): number {
  return useSyncExternalStore(changes.subscribe, changes.version);
}

const ChatContext = createContext<ChatModel | null>(null);

export function ChatProvider({ chat, children }: { chat: ChatModel; children: ReactNode }) {
  return <ChatContext value={chat}>{children}</ChatContext>;
}

/** The open chat; re-renders when it changes. */
export function useChat(): ChatModel {
  const chat = useContext(ChatContext);
  if (!chat) throw new Error("useChat() was called outside ChatProvider. Wrap the app in <ChatProvider>.");
  useSyncExternalStore(chat.changes.subscribe, chat.changes.version);
  return chat;
}

const ApprovalsContext = createContext<Approvals | null>(null);

export function ApprovalsProvider({ approvals, children }: { approvals: Approvals; children: ReactNode }) {
  return <ApprovalsContext value={approvals}>{children}</ApprovalsContext>;
}

/** The approval window's state; re-renders when it changes. */
export function useApprovals(): Approvals {
  const approvals = useContext(ApprovalsContext);
  if (!approvals) throw new Error("useApprovals() was called outside ApprovalsProvider. Wrap the app in <ApprovalsProvider>.");
  useSyncExternalStore(approvals.changes.subscribe, approvals.changes.version);
  return approvals;
}

const AutomationsContext = createContext<Automations | null>(null);

export function AutomationsProvider({ automations, children }: { automations: Automations; children: ReactNode }) {
  return <AutomationsContext value={automations}>{children}</AutomationsContext>;
}

/** The MetaMask automations' page state; re-renders when it changes. */
export function useAutomations(): Automations {
  const automations = useContext(AutomationsContext);
  if (!automations) throw new Error("useAutomations() was called outside AutomationsProvider. Wrap the app in <AutomationsProvider>.");
  useSyncExternalStore(automations.changes.subscribe, automations.changes.version);
  return automations;
}

const LimitOrdersContext = createContext<LimitOrders | null>(null);

export function LimitOrdersProvider({ limits, children }: { limits: LimitOrders; children: ReactNode }) {
  return <LimitOrdersContext value={limits}>{children}</LimitOrdersContext>;
}

/** The limit orders' page state; re-renders when it changes. */
export function useLimitOrders(): LimitOrders {
  const limits = useContext(LimitOrdersContext);
  if (!limits) throw new Error("useLimitOrders() was called outside LimitOrdersProvider. Wrap the app in <LimitOrdersProvider>.");
  useSyncExternalStore(limits.changes.subscribe, limits.changes.version);
  return limits;
}
