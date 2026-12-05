// Component tests import from here (not @testing-library/react) so each test starts on a clean screen.
import { createElement, type ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach } from "vitest";
import { MockEip1193Provider } from "../../../tests/helpers/mock-eip1193.js";
import { ChatModel } from "@/features/chat/lib/chat-model";
import type { Entry } from "@/features/sessions/lib/entries";
import { NETWORK } from "@/lib/config";
import { createServices, type Services } from "@/providers/services";
import { Approvals } from "@/features/transfers/lib/approvals";
import { Automations } from "@/features/automations/lib/automations";
import { LimitOrders } from "@/features/limit-orders/lib/limit-orders";
import { ApprovalsProvider, AutomationsProvider, ChatProvider, LimitOrdersProvider, ServicesProvider } from "@/providers/services-provider";

afterEach(cleanup);

// jsdom has <dialog> but not showModal() / close().
if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
}

// jsdom has no matchMedia: report a wide (desktop) screen.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (media: string) => ({ media, matches: true, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
}

const offline = (async () => Promise.reject(new TypeError("offline"))) as typeof fetch;
const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** The chat server's /state and /contacts routes over Maps, as state_db.py and contacts_db.py keep them. */
export function memoryState() {
  const values = new Map<string, string>();
  const contacts = new Map<string, unknown>();
  /** The answer for a /state or /contacts request, or null for any other address. */
  const handle = (url: string, init?: RequestInit): Response | null => {
    const { pathname, searchParams } = new URL(url);
    const method = init?.method ?? "GET";
    if (pathname === "/state") return json(200, { values: Object.fromEntries(values) });
    if (pathname.startsWith("/state/")) {
      const key = decodeURIComponent(pathname.slice("/state/".length));
      if (method === "PUT") values.set(key, (JSON.parse(String(init?.body)) as { value: string }).value);
      return json(200, method === "PUT" ? { saved: true } : { deleted: values.delete(key) });
    }
    if (pathname !== "/contacts") return null;
    const network = searchParams.get("network") ?? "";
    if (method === "POST") contacts.set(network, (JSON.parse(String(init?.body)) as { contacts: unknown }).contacts);
    return json(200, method === "POST" ? { saved: true } : { saved: contacts.has(network), contacts: contacts.get(network) ?? [] });
  };
  return { values, contacts, handle };
}

type SavedChat = { id: string; title: string; renamed: boolean; createdAt: number; updatedAt: number; entries: Entry[] };

/** The chat server's /chats routes over a Map, as packages/agent/chats_db.py keeps them. */
export function memoryChats() {
  const chats = new Map<string, SavedChat>();
  let clock = 0;
  const summary = ({ id, title, renamed, createdAt, updatedAt }: SavedChat) => ({ id, title, renamed, createdAt, updatedAt });
  /** The answer for a /chats request, or null for any other address. */
  const handle = (url: string, init?: RequestInit): Response | null => {
    const parts = new URL(url).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "chats") return null;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (parts.length === 1 && method === "GET") return json(200, { chats: [...chats.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(summary) });
    if (parts.length === 1 && method === "POST") {
      // error-message-ok: the fake server answers as chats_db.py does
      if (chats.has(body.id)) return json(409, { error: "A chat with this id is already saved." });
      const chat = { id: body.id, title: body.title, renamed: false, createdAt: ++clock, updatedAt: clock, entries: [] };
      chats.set(chat.id, chat);
      return json(200, { ...chat });
    }
    const chat = chats.get(parts[1]!);
    if (!chat) return json(404, { error: "This chat is not saved on the chat server any more. Reload the page, then choose another chat." });
    chat.updatedAt = method === "GET" ? chat.updatedAt : ++clock;
    if (parts.length === 2 && method === "GET") return json(200, structuredClone(chat));
    if (parts.length === 2 && method === "PATCH") return (Object.assign(chat, body), json(200, { saved: true }));
    if (parts.length === 2 && method === "DELETE") return json(200, { deleted: chats.delete(chat.id) });
    const i = chat.entries.findIndex((e) => e.id === body.id);
    if (i < 0) chat.entries.push(body);
    else chat.entries[i] = body;
    return json(200, { saved: true });
  };
  return { chats, handle };
}

/**
 * `fetchImpl` behind a /health that says privacy mode is off (the page sends no message before the
 * server says) and the /chats routes of `chats`.
 */
export const withHealth = (fetchImpl: typeof fetch, chats = memoryChats()): typeof fetch =>
  (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith("/health") ? new Response(JSON.stringify({ status: "ok", privacy: false }), { status: 200 }) : (chats.handle(String(url), init) ?? fetchImpl(url, init))) as typeof fetch;

/** The chat server reads the page's network from each request that depends on it; the fake one refuses any other. */
const onPageNetwork = (url: string | URL | Request, path: string): boolean => {
  const u = new URL(String(url));
  return u.pathname === path && u.searchParams.get("network") === NETWORK.key;
};

/** A fake chat server: each POST /chat answers with the next scripted step; /health says privacy mode is off; /chats keeps chats in `chats`; everything else is offline. */
export function chatServer(steps: unknown[], chats = memoryChats()) {
  const requests: unknown[] = [];
  const fetchImpl = withHealth((async (url: string | URL | Request, init?: RequestInit) => {
    if (!onPageNetwork(url, "/chat") || !steps.length) throw new TypeError("offline");
    requests.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(steps.shift()), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch, chats);
  return { fetchImpl, requests, steps, chats: chats.chats, handle: chats.handle };
}

export const answer = (content: string) => ({ decision: { action: "final_response", tool_calls: [], content }, blocked: false });
export const toolCall = (name: string, args: Record<string, unknown>) => ({
  decision: { action: "tool_call", tool_calls: [{ type: "tool_call", id: "c1", name, arguments: JSON.stringify(args) }] },
  blocked: false,
});

/**
 * intent-v13's judge, as the chat server's POST /judge answers: yes, the user asked for the payment in the first
 * message it was shown (the one that holds the payment's values). A fixed answer, no model; the judge's other answers
 * are tested on the layer itself (tests/core/intent/layer/v13.test.ts).
 */
const YES = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes", reason: "asked" };
/** Every /judge body the fake chat server got, oldest first (tests clear it). */
export const judgeBodies: unknown[] = [];
const judgeYes = (init?: RequestInit): Response => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { proposals?: unknown[] };
  judgeBodies.push(body);
  // Several payments of one step: an answer each, in order.
  const proposals = body.proposals;
  return new Response(JSON.stringify(proposals ? { answers: proposals.map(() => YES) } : { answer: YES }), { status: 200 });
};

/**
 * Services over a fake MetaMask on the app's network (account null = not connected). The chat server
 * keeps saved values and contacts in `saved` (pass the same one again for a reload) and its /judge says yes
 * (`judgeYes`); its other routes are unreachable unless `fetchImpl` answers. `judge: "fetch"` sends /judge to
 * `fetchImpl` too, for a harness with a real chat server (tests/legitimate_requests/live).
 */
export async function testServices(account: string | null = "0x0000000000000000000000000000000000000a11", fetchImpl: typeof fetch = offline, saved: Pick<ReturnType<typeof memoryState>, "handle"> = memoryState(), judge: "yes" | "fetch" = "yes") {
  const win = typeof window === "undefined" ? nodeWindow() : window;
  win.localStorage.clear();
  const balances = account ? { [account]: 10n ** 19n } : {}; // 10 ETH
  const metamask = Object.assign(new MockEip1193Provider({ account, chainId: NETWORK.chainId, balances }), { isMetaMask: true });
  Object.defineProperty(win, "ethereum", { value: metamask, configurable: true });
  // The user chose this browser's wallet earlier, so the page reconnects it (it never picks one by itself).
  win.localStorage.setItem("ethps.wallet-source.v1", "browser:injected");
  // The chat server's /rpc node: an honest second node over the same chain, for the two-node read check.
  const rpc = async (init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    const result = await metamask.request({ method, params });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const withSaved = (async (url: string | URL | Request, init?: RequestInit) =>
    onPageNetwork(url, "/rpc")
      ? rpc(init)
      : judge === "yes" && onPageNetwork(url, "/judge")
        ? judgeYes(init)
        : (saved.handle(String(url), init) ?? fetchImpl(url, init))) as typeof fetch;
  const services = await createServices(win, withSaved);
  return { services, metamask, saved };
}

/**
 * What createServices needs of a window, for tests in plain Node. Tests that create proposals run
 * there: under jsdom, ethers refuses Node's byte arrays (another realm), which no real browser does.
 */
function nodeWindow(): Window {
  const storage = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, String(v)),
      removeItem: (k: string) => void m.delete(k),
      clear: () => m.clear(),
      get length() {
        return m.size;
      },
      key: (i: number) => [...m.keys()][i] ?? null,
    };
  };
  return {
    localStorage: storage(),
    sessionStorage: storage(),
    location: { hash: "", pathname: "/", search: "", origin: "http://localhost" },
    history: { replaceState() {} },
    addEventListener() {},
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  } as unknown as Window;
}

/** Renders `ui` inside the app's providers (services, chat, approvals, automations, limit orders), as main.tsx does. */
export function renderWithApp(
  ui: ReactNode,
  services: Services,
  chat = new ChatModel(services),
  approvals = new Approvals(services, chat),
  automations = new Automations(services, chat, approvals),
  limits = new LimitOrders(services, chat, approvals, automations),
) {
  const inner = createElement(AutomationsProvider, { automations, children: createElement(LimitOrdersProvider, { limits, children: ui }) });
  const tree = createElement(ServicesProvider, { services, children: createElement(ChatProvider, { chat, children: createElement(ApprovalsProvider, { approvals, children: inner }) }) });
  return { chat, approvals, automations, limits, ...render(tree) };
}

export * from "@testing-library/react";
