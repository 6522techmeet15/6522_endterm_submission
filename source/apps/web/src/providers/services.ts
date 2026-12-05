import { HttpCowOrderBook } from "#packages/adapters/orderbook/cow-api.js";
import { ModelPicker } from "@/features/model-picker/lib/model-picker";
import { withRoute, type ModelPick } from "@/features/model-picker/lib/models";
import { Eip1193Wallet, type Eip1193Provider } from "#packages/adapters/wallets/browser/eip1193-wallet.js";
import { crossChecked, finalizedHead, httpProvider, preferWhenReady } from "#packages/adapters/wallets/browser/cross-checked.js";
import { readsFromNode } from "#packages/adapters/wallets/browser/node-reads.js";
import type { HeliosMessage, HeliosRequest, HeliosStart } from "./helios.worker";
import { appRpcUrl, LIGHT_CLIENT } from "#packages/shared/config/networks.js";
import { chainChecks } from "@/lib/chain-checks";
import { BrowserWallets } from "#packages/adapters/wallets/browser/eip6963.js";
import { isWalletConnectProjectId, WalletConnectConnection } from "#packages/adapters/wallets/walletconnect/walletconnect.js";
import { BrowserSessionKeyStore } from "#packages/adapters/wallets/session/session-key.js";
import { openClaimContext, ticketContext } from "#packages/adapters/wallets/session/delegation-redeemer.js";
import type { AuditEvent } from "#packages/core/audit/index.js";
import { WalletAutomations } from "#packages/core/automations/index.js";
import { AccessController } from "#packages/core/controller/index.js";
import { createIntentLayerV13, createMcpIntentLayer, type JudgeAnswer, type JudgeRequest, type WithdrawJudgeRequest } from "#packages/core/intent/index.js";
import { LimitOrderController, limitOrdersNotConfigured } from "#packages/core/limit/index.js";
import { AddressBook, TokenRegistry } from "#packages/core/permissions/index.js";
import { AgentToolRegistry, HttpDocumentClient, HttpExplorerClient, systemClock, type ChatCardsPort } from "#packages/core/tools/index.js";
import type { Address, AtomicBatchSupport } from "#packages/core/wallet/index.js";
import { delegationFrameworkFor } from "#packages/shared/config/delegation.js";
import { AccessLayerError, toErrorInfo } from "#packages/shared/errors/errors.js";
import { appKeys, automationStore, saveAgentGrant, savedBudgets } from "@/features/automations/lib/automations";
import { createActivityRecorder, httpActivityRemote } from "@/features/activity/lib/activity";
import { httpTurnLog, type JudgeModelCall, type JudgeTrace } from "@/features/chat/lib/turn-flow";
import {
  DEFAULT_CHAT_URL,
  DEFAULT_HEALTH_URL,
  fetchDebugMode,
  fetchModelRoute,
  fetchPrivateConnection,
  fetchZkapiClient,
  PRIVATE_WINDOW_KEY,
  takePrivateWindow,
  httpRequestStep,
  type ModelRoute,
  type RequestStep,
  type PrivateConnection,
  type ZkapiClient,
} from "@/features/chat/lib/chat-loop";
import { createContactsModel, createContactStore, httpContactsRemote, type ContactsStatus } from "@/features/contacts/lib/contacts-store";
import { ChatDocumentsHttp, DocumentAttachments, READER_TOKEN, READER_URL, ReaderHttp } from "@/features/documents/lib/documents";
import { MCP_CLIENT_NAMES, takeMcpClient, takeMcpToken } from "@/features/mcp-bridge/lib/mcp-bridge";
import { limitStore, TypedMessages } from "@/features/limit-orders/lib/limit-orders";
import { ChatStore, CURRENT_KEY } from "@/features/sessions/lib/chat-store";
import { loadAgentLimit, saveAgentLimit } from "@/features/settings/lib/agent-limit";
import { httpPrivateWords } from "@/features/settings/lib/private-words";
import { browserSpendStore, loadBudgets, saveBudgets } from "@/features/settings/lib/budgets";
import type { Budget } from "#packages/core/permissions/index.js";
import { APP_RPC_URL, automationEnabled, createAutomation, directRelay, relayFetch, setAutomationEnabled } from "@/features/transfers/lib/automation";
import { SavedProposalStore } from "@/features/transfers/lib/proposal-storage";
import { WalletConnection } from "@/features/wallet/lib/wallet";
import { netLog } from "@/lib/net-log";
import { ServerStorage } from "@/lib/server-storage";
import { createChanges, createToasts, type NoticeTone } from "@/lib/utils";
import { CONTROL_TOKEN, createControlClient, type ZkapiClient as EthpsZkapiClient } from "@/features/system/lib/control";
import { AGENT_LIMIT_CEILING_WEI, CHAT_SERVER_ORIGIN, CHAT_TOKEN, COW_CONFIG, LOCAL_SEED_CONTACTS, NETWORK, POLICY, PRIORITY_FEE_WEI, REJECTION_LIMIT, TOKENS, UNISWAP_CONFIG, WALLETCONNECT_PROJECT_ID, PAGE, withNetwork } from "@/lib/config";

const safe = (get: () => Storage): Storage | null => {
  try {
    return get();
  } catch {
    return null;
  }
};

/**
 * Helios (a light client, in WebAssembly) for the networks in LIGHT_CLIENT: it verifies block headers with
 * the sync committee's signatures, so the two-node check no longer has to trust a company's node. Loaded
 * only when needed; rejects (the relay stays the second node) where there is none, under tests, or when it
 * cannot sync.
 */
async function lightClient(key: string): Promise<Eip1193Provider> {
  // error-message-ok: never shown: preferWhenReady catches it, and the relay stays the second node
  if (!LIGHT_CLIENT[key] || import.meta.env.MODE === "test" || !("WebAssembly" in globalThis)) throw new Error("This network has no light client.");
  // Helios runs in its own thread (helios.worker.ts), so its sync never freezes the page, and talks only to
  // the chat server, which passes its requests on to the light-client nodes on its proxy route, never
  // directly (/light/...): the nodes never see the address of the user. The page's own fetch is untouched.
  const since = Date.now();
  chainChecks.setLightClient({ state: "syncing", since });
  const worker = new Worker(new URL("./helios.worker.ts", import.meta.url), { type: "module" });
  const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  let next = 0;
  const synced = new Promise<void>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<HeliosMessage>) => {
      if (data.kind === "synced") resolve();
      else if (data.kind === "failed") reject(new Error(data.reason));
      else {
        const w = waiting.get(data.id);
        waiting.delete(data.id);
        if (data.error === undefined) w?.ok(data.result);
        else w?.fail(new Error(data.error));
      }
    };
    // error-message-ok: never shown: preferWhenReady catches it, and the relay stays the second node
    worker.onerror = () => reject(new Error("The light client could not start."));
  });
  worker.postMessage({ kind: "start", network: key, prefix: `${CHAT_SERVER_ORIGIN}/light/${key}/`, token: CHAT_TOKEN } satisfies HeliosStart);
  try {
    await synced;
    chainChecks.setLightClient({ state: "synced", at: Date.now(), syncMs: Date.now() - since });
    const helios: Eip1193Provider = {
      request: ({ method, params }) =>
        new Promise((ok, fail) => {
          const id = ++next;
          waiting.set(id, { ok, fail });
          worker.postMessage({ kind: "request", id, method, ...(params ? { params } : {}) } satisfies HeliosRequest);
        }),
    };
    return finalizedHead(helios, (head) => chainChecks.setHead(head));
  } catch (e) {
    worker.terminate();
    chainChecks.setLightClient({ state: "failed", reason: e instanceof Error ? e.message.slice(0, 200) : String(e), at: Date.now() });
    throw e;
  }
}

/** MetaMask's node checked against a second one (Helios once synced, else the relay); every check is shown in the debug Network tab. */
function checkedProvider(walletProvider: Eip1193Provider, fetchImpl: typeof fetch, readsViaRelay: () => boolean): Eip1193Provider {
  // error-message-ok: a status label in the debug Network tab, not an error
  if (!LIGHT_CLIENT[NETWORK.key]) chainChecks.setLightClient({ state: "off", reason: `${NETWORK.name} has no light client` });
  const second = preferWhenReady(lightClient(NETWORK.key), httpProvider(APP_RPC_URL, relayFetch(CHAT_TOKEN, fetchImpl)));
  // error-message-ok: "Helios" / "relay node" label which node answered, in the debug Network tab
  // A phone wallet's reads already go through /rpc, so the relay as second node would compare it with itself.
  const unchecked = () => readsViaRelay() && !second.isReady();
  // Helios ready but unable to answer one read: the relay answers it, which is again the phone wallet's own node (#365).
  return crossChecked(walletProvider, second as Eip1193Provider, Date.now, (report) => chainChecks.add(report, report.verified ? "Helios" : "relay node"), unchecked, readsViaRelay);
}

/**
 * Everything the page creates once (what chat.ts sets up at its top), without any screen. Waits for the
 * saved values and contacts (the chat server's general.db) before anything reads them.
 */
export async function createServices(win: Window, fetchImpl: typeof fetch = fetch.bind(globalThis)) {
  /** This browser keeps only the open chat's id (ChatStore); everything else is saved on the chat server. */
  const local = safe(() => win.localStorage);
  const tabStorage = safe(() => win.sessionStorage);
  const storage = await ServerStorage.load(new URL("/state", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl, local, [CURRENT_KEY, PRIVATE_WINDOW_KEY]);

  // MCP mode: Claude Code (or another client) chats with the user and calls this page's tools.
  const mcpToken = takeMcpToken(win.location.hash, tabStorage);
  const mcpClient = takeMcpClient(win.location.hash, storage);
  if (mcpToken && win.location.hash) win.history.replaceState(null, "", win.location.pathname + win.location.search);
  const mcp = mcpToken ? { token: mcpToken, client: mcpClient, names: MCP_CLIENT_NAMES[mcpClient] } : null;
  // The private browser window (./ethps browser): the note under the chat box warns in any other window.
  const privateWindow = takePrivateWindow(win.location.search, local);
  const query = new URLSearchParams(win.location.search);
  if (query.has("private_window")) {
    query.delete("private_window");
    win.history.replaceState(null, "", win.location.pathname + (query.size ? `?${query}` : "") + win.location.hash);
  }

  const intentLayer = mcp ? createMcpIntentLayer(mcp.names.short) : createIntentLayerV13();
  /** Each judge call as it ends, for debug mode's Agent communication tab (ChatModel records it in the turn). */
  const judgeListeners = new Set<(trace: JudgeTrace) => void>();
  /** The chat the user is sending from, set by ChatModel: each proposal keeps it (repeat warnings stay in one chat). */
  const openChat = { id: "", model: null as ModelPick | null };
  /** The model picker (features/model-picker): the app-wide lists, and loading a chat's model. */
  const models = new ModelPicker(new URL("/", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl, storage);
  void models.refresh();
  /** The open chat's model for /chat and /judge, with the hosted route chosen now; undefined: the app-wide model. */
  const chatModel = () => (openChat.model ? withRoute(openChat.model, models.settings.route) : undefined);
  /**
   * One POST /judge on the chat server (packages/agent/intent_judge.py): the body for one payment, a withdrawal, or
   * several payments of one step. Each call is reported to the listeners once, with every payment of a batched call.
   */
  const postJudge = async (body: unknown, requests: readonly (JudgeRequest | WithdrawJudgeRequest)[], answersOf: (b: { answer?: unknown; answers?: unknown }) => readonly JudgeAnswer[] | null): Promise<readonly JudgeAnswer[]> => {
    const started = Date.now();
    const told = (rest: Omit<JudgeTrace, "ms" | "request" | "payments">, answers: readonly JudgeAnswer[] = []) => {
      const payments = requests.length > 1 ? requests.map((r, i) => ({ request: r as JudgeRequest, ...(answers[i] ? { answer: answers[i] } : {}) })) : undefined;
      judgeListeners.forEach((l) => l({ ms: Date.now() - started, request: requests[0]!, ...rest, ...(payments ? { payments } : {}) }));
    };
    try {
      const res = await fetchImpl(withNetwork(new URL("/judge", DEFAULT_CHAT_URL)), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(CHAT_TOKEN ? { "X-Chat-Token": CHAT_TOKEN } : {}) },
        // The judge reads the chat on the chat's own model, as the chat does.
        body: JSON.stringify({ ...(body as object), model: chatModel() }),
      });
      const got = (await res.json().catch(() => null)) as { answer?: unknown; answers?: unknown; call?: unknown; error?: unknown } | null;
      const answers = res.ok && got ? answersOf(got) : null;
      // error-message-ok: never shown; the controller treats any failure as "judge unavailable" and the user is asked
      if (!answers || answers.length !== requests.length) throw new Error(`judge ${res.status}${typeof got?.error === "string" ? `: ${got.error}` : ""}`);
      const call = judgeCallOf(got?.call);
      told({ answer: answers[0]!, ...(call ? { call } : {}) }, answers);
      return answers;
    } catch (error) {
      told({ error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };
  /** intent-v13's judge: one /judge call per proposed payment (or per withdrawal). */
  const judge = !mcp
    ? async (request: JudgeRequest | WithdrawJudgeRequest): Promise<JudgeAnswer> =>
        (await postJudge(request, [request], (b) => (b.answer ? [b.answer as JudgeAnswer] : null)))[0]!
    : undefined;
  /** The same judge for several payments of one step that read the same messages: one call, an answer each. */
  const judgeMany = !mcp
    ? (requests: readonly JudgeRequest[]): Promise<readonly JudgeAnswer[]> =>
        postJudge({ messages: requests[0]!.messages, proposals: requests.map((r) => r.proposal) }, requests, (b) => (Array.isArray(b.answers) ? (b.answers as JudgeAnswer[]) : null))
    : undefined;
  const reader = new ReaderHttp(READER_URL, READER_TOKEN, fetchImpl);
  // Checked documents live in the chat server's general.db; the page reaches them with CHAT_TOKEN.
  const chatServerOrigin = new URL("/", DEFAULT_CHAT_URL).toString();
  const documents = new DocumentAttachments(reader, CHAT_TOKEN ? new ChatDocumentsHttp(chatServerOrigin, CHAT_TOKEN, fetchImpl) : null);
  /** The user's messages in the open chat (a limit order's amount and price must be among them). */
  const typedMessages = new TypedMessages();

  const addressBook = new AddressBook([]);
  // Token labels and the currency symbol are read as assets, so they cannot be contact names.
  const reservedNames = [...TOKENS.map((t) => t.symbol), NETWORK.currencySymbol];
  const contactsSync = { status: null as ContactsStatus | null, changes: createChanges() };
  const contactStore = createContactStore({
    remote: httpContactsRemote(new URL("/contacts", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl),
    networkKey: NETWORK.key,
    seed: LOCAL_SEED_CONTACTS.map((c) => ({ name: c.name, address: c.address as Address })),
    reserved: reservedNames,
    onStatus: (status) => {
      contactsSync.status = status;
      contactsSync.changes.notify();
    },
  });
  const contacts = createContactsModel(contactStore, addressBook);
  await contactStore.sync();
  contacts.load();

  // Only the Settings controls change these; the controller holds the live limit.
  const settings = {
    agentLimitWei: loadAgentLimit(storage, NETWORK.key, POLICY.maxNativeTransferWei, AGENT_LIMIT_CEILING_WEI),
    /** The daily and weekly spending budgets (#108); the controller holds the live ones. */
    budgets: loadBudgets(storage, NETWORK.key) as readonly Budget[],
    automaticOn: automationEnabled(storage),
    changes: createChanges(),
    /** False when the saved values could not be loaded: the limit then lasts until a reload. */
    setLimit(wei: bigint): boolean {
      settings.agentLimitWei = wei;
      saveAgentLimit(storage, NETWORK.key, wei);
      settings.changes.notify();
      return storage.loadError === null;
    },
    /** False when the browser blocked saving: the budgets then last until a reload. */
    setBudgets(budgets: readonly Budget[]): boolean {
      settings.budgets = budgets;
      const kept = saveBudgets(storage, NETWORK.key, budgets);
      settings.changes.notify();
      return kept;
    },
    setAutomatic(on: boolean): void {
      settings.automaticOn = on;
      setAutomationEnabled(storage, on);
      settings.changes.notify();
    },
  };
  // Never in MCP mode: automatic payments need the user's own words, which this page does not see there.
  const automation = mcp ? undefined : createAutomation(storage, () => settings.automaticOn);
  // One queue for the app's own keys: Pay now and MetaMask permissions never make two at once.
  const keys = appKeys(automation?.keys ?? new BrowserSessionKeyStore());

  /** Saved chats (general.db on the chat server). */
  const chatStore = new ChatStore(new URL("/chats", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl, local);
  // chatId: the open chat, so the server adds a tagged document's text only when it belongs to it.
  const chatStep: RequestStep = (messages, toolChoice, stop, options) =>
    httpRequestStep(withNetwork(DEFAULT_CHAT_URL), fetchImpl, CHAT_TOKEN, { chatId: chatStore.current() ?? undefined, model: chatModel() })(messages, toolChoice, stop, options);

  // How the chat model is reached: the notes under the chat box.
  const control = CONTROL_TOKEN ? createControlClient(fetchImpl) : null;
  const model = {
    route: "unknown" as ModelRoute,
    /** zkapi only: whether its client answers. Asked again by the notes under the chat box while the page is open. */
    zkapi: null as ZkapiClient | null,
    /** zkapi only, in a page `ethps start` started: the client ETHPS runs (Settings > zkAPI): its password and deposit (#508, #509). */
    ethpsZkapi: null as EthpsZkapiClient | null,
    refreshZkapi: async () => {
      const [zkapi, ethps] = await Promise.all([fetchZkapiClient(DEFAULT_HEALTH_URL, fetchImpl, CHAT_TOKEN), control ? control.zkapi?.() : null]);
      // undefined: the control server did not answer this time; the last answer stands.
      const ethpsZkapi = ethps === undefined ? model.ethpsZkapi : ethps;
      const same = zkapi?.client === model.zkapi?.client && zkapi?.fallback === model.zkapi?.fallback && JSON.stringify(ethpsZkapi) === JSON.stringify(model.ethpsZkapi);
      if (same) return;
      model.zkapi = zkapi;
      model.ethpsZkapi = ethpsZkapi;
      model.changes.notify();
    },
    /** This page runs in ./ethps browser's private window, where MetaMask's traffic goes through Tor too. */
    privateWindow,
    /** Whether the private connection (Tor) works (#260). Asked again by the notes under the chat box. */
    privateConnection: "unknown" as PrivateConnection,
    refreshPrivate: async () => {
      const state = await fetchPrivateConnection(DEFAULT_HEALTH_URL, fetchImpl, CHAT_TOKEN);
      // The OK was for this outage only: working again, turned off, or no answer (a restarted chat server)
      // ends it, and the page's network requests go privately again without being asked.
      const ended = state !== "down" && directRelay.allowed;
      if (ended) directRelay.allowed = false;
      if (state === model.privateConnection && !ended) return;
      model.privateConnection = state;
      model.changes.notify();
    },
    /** The user's click under the chat box: the page's network requests may go directly until it works again. */
    allowDirectRelay: () => {
      directRelay.allowed = true;
      model.changes.notify();
    },
    get directRelay() {
      return directRelay.allowed;
    },
    changes: createChanges(),
  };
  void fetchModelRoute(DEFAULT_HEALTH_URL, fetchImpl, CHAT_TOKEN).then((route) => {
    model.route = route;
    model.changes.notify();
  });
  void model.refreshZkapi();
  void model.refreshPrivate();
  directRelay.onDown.add(() => void model.refreshPrivate());

  const auditListeners = new Set<(event: AuditEvent) => void>();
  const debug = { enabled: false, changes: createChanges() };
  void fetchDebugMode(DEFAULT_HEALTH_URL, fetchImpl, CHAT_TOKEN).then((on) => {
    debug.enabled = on;
    netLog.setEnabled(on);
    debug.changes.notify();
  });

  const toasts = createToasts();
  /** A notice about the app itself (wallet, settings, storage): a toast on the open page, never a chat line. */
  const notice = (text: string, tone: NoticeTone = "info") => toasts.push(text, tone);
  /** The open chat's cards, lent by the chat (revoke_proposal). */
  let chatCards: ChatCardsPort | null = null;
  storage.onError = (message) => notice(message, "error");
  // Every wallet extension in this browser (EIP-6963); none is fine: a phone wallet can still be connected.
  const browsers = new BrowserWallets(win as unknown as ConstructorParameters<typeof BrowserWallets>[0], (p, name) => netLog.wrapProvider(p, name));
  const wallet = new WalletConnection({
    browsers,
    storage,
    openPhone: isWalletConnectProjectId(WALLETCONNECT_PROJECT_ID)
      ? () =>
          WalletConnectConnection.open({
            projectId: WALLETCONNECT_PROJECT_ID,
            chainId: NETWORK.chainId,
            rpcUrl: NETWORK.rpcUrl,
            // The page's own reads go through the chat server's relay (Tor when LLM_PROXY_URL is set).
            readUrl: APP_RPC_URL,
            fetch: relayFetch(CHAT_TOKEN, fetchImpl),
            metadata: { name: "ETHPS", description: "Ask about your wallet. You approve every transfer.", url: win.location.origin, icons: [] },
            // Its requests show in the debug network view like a browser wallet's.
          }).then((phone) => netLog.wrapProvider(phone, "Phone wallet"))
      : null,
    onPhoneDisconnected: () => notice("Your phone wallet disconnected. Click Connect wallet to connect it again.", "warning"),
  });

  const activityRemote = CHAT_TOKEN ? httpActivityRemote(new URL("/activity", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl) : null;
  const activityRecorder = createActivityRecorder(activityRemote, NETWORK.key);

  /** Set by start(): the wallet adapter, the controller and the agent's tools, or why they could not start. */
  const core = {
    walletAdapter: null as Eip1193Wallet | null,
    controller: null as AccessController | null,
    registry: null as AgentToolRegistry | null,
    /** The app's trusted token list (its "did you mean" buttons for an unknown symbol). */
    tokens: null as TokenRegistry | null,
    /** MetaMask automations: the registry gets only the agent's port; the page confirms. */
    automations: null as WalletAutomations | null,
    /** CoW limit orders; null where this network has none, with the reason in limitsUnavailable. */
    limits: null as LimitOrderController | null,
    limitsUnavailable: COW_CONFIG ? null : limitOrdersNotConfigured(NETWORK.name),
    error: null as string | null,
    changes: createChanges(),
  };

  async function start(): Promise<void> {
    if (storage.loadError) notice(storage.loadError, "error");
    // Before the controller starts, so proposals kept from before the reload are not dropped as an account change.
    await wallet.restore();
    try {
      // On the local chain the reads come from Anvil itself (the chat server's relay), not MetaMask's cached
      // "latest", which can stay on an old block until the page is reloaded. Signing and sending stay with the wallet.
      const provider = NETWORK.key === "anvil" ? readsFromNode(wallet.provider, httpProvider(APP_RPC_URL, relayFetch(CHAT_TOKEN, fetchImpl))) : wallet.provider;
      const walletAdapter = new Eip1193Wallet(provider, { id: "user-wallet", priorityFeeWei: PRIORITY_FEE_WEI });
      const tokens = new TokenRegistry(TOKENS);
      const proposalTtlMs = PAGE["web.proposal_ttl_s"] * 1000;
      const controller = new AccessController({
        wallet: walletAdapter,
        // Pre-payment reads must agree between MetaMask's node and a second one: the light client once it has
        // synced (it proves its answers), the chat server's (/rpc) node until then or when it cannot answer.
        ...(NETWORK.key !== "anvil" && appRpcUrl(NETWORK, PAGE["network.use_public_rpc"]) ? { checkedReads: new Eip1193Wallet(checkedProvider(wallet.provider, fetchImpl, () => wallet.source === "phone"), { id: "user-wallet", priorityFeeWei: PRIORITY_FEE_WEI }) } : {}),
        network: NETWORK,
        policy: { ...POLICY, maxNativeTransferWei: settings.agentLimitWei, budgets: settings.budgets },
        rejectionLimit: REJECTION_LIMIT,
        proposalTtlMs,
        addressBook,
        intentLayer,
        tokens,
        // A contact the user names must be the one paid. MCP mode never sees the user's words, so it is skipped there.
        ...(mcp ? {} : { currentUserRequest: () => documents.latestUserRequest, currentChat: () => openChat.id || undefined }),
        ...(judge ? { judge } : {}),
        ...(judgeMany ? { judgeMany } : {}),
        store: new SavedProposalStore(storage),
        spendStore: browserSpendStore(storage, NETWORK.key),
        ...(UNISWAP_CONFIG ? { uniswap: UNISWAP_CONFIG } : {}),
        ...(automation ? { automation } : {}),
        audit: (event) => {
          if (!debug.enabled) return;
          console.info("[access-layer audit]", event.type, event.requestId, event.reasonCode ?? "");
          auditListeners.forEach((l) => l(event));
        },
      });
      const automations = new WalletAutomations({
        guard: controller.automationGuard(),
        ...(mcp ? {} : { currentUserRequest: () => documents.latestUserRequest }),
        provider: wallet.provider,
        wallet: walletAdapter,
        network: NETWORK,
        framework: delegationFrameworkFor(NETWORK.key),
        addressBook,
        tokens,
        allowances: () => controller.agentPort().getTokenAllowances({}),
        appKey: keys.address,
        openClaim: async (account, chainId, context, delegationManager) => {
          const key = await keys.load(account, chainId);
          // error-message-ok: caught by the automations service, which shows its own message on the card
          if (!key) throw new Error("no app key");
          return openClaimContext(key.signer, context, delegationManager, chainId);
        },
        store: automationStore(storage),
        claimBaseUrl: new URL("./", `${win.location.origin}${win.location.pathname}`).href,
        walletIdentity: () => wallet.identity(),
        onAgentGrant: (saved) => saveAgentGrant(storage, saved),
        budgets: (account, chainId) => savedBudgets(storage, account, chainId),
        issueTicket: async (account, chainId, context, caveats, delegationManager) => {
          const key = await keys.load(account, chainId);
          // error-message-ok: caught by the automations service, which shows its own message on the card
          if (!key) throw new Error("no app key");
          return ticketContext(key.signer, context, caveats, delegationManager, chainId);
        },
        ttlMs: proposalTtlMs,
      });
      const limits = COW_CONFIG
        ? new LimitOrderController({
            wallet: walletAdapter,
            network: NETWORK,
            policy: { ...POLICY, maxNativeTransferWei: settings.agentLimitWei },
            budget: controller.limitOrderBudget(),
            tokens,
            cow: COW_CONFIG,
            orderBook: new HttpCowOrderBook(COW_CONFIG.apiBaseUrl, fetchImpl),
            ...(UNISWAP_CONFIG ? { uniswap: UNISWAP_CONFIG } : {}),
            // MCP mode never sees the user's words: every value then needs the user's tick on the card.
            userTexts: mcp ? "not_seen" : () => typedMessages.list(),
            store: limitStore(storage, NETWORK.key),
            proposalTtlMs,
          })
        : null;
      const registry = new AgentToolRegistry(
        controller.agentPort(),
        addressBook,
        {
          // read_document: the document's payment values from general.db; the chat server adds its text for the model.
          source: new HttpDocumentClient(chatServerOrigin, CHAT_TOKEN, fetchImpl),
          currentUserRequest: () => documents.latestUserRequest,
        },
        automations.agentPort(),
        limits ? { port: limits.agentPort() } : { unavailable: core.limitsUnavailable ?? limitOrdersNotConfigured(NETWORK.name) },
        // get_current_time: the browser's clock, so the person using the page decides today's date and time.
        systemClock,
        // revoke_proposal: MCP mode has no chats.
        mcp
          ? undefined
          : {
              revoke: (id) => {
                if (!chatCards) throw new AccessLayerError("UNSUPPORTED_ACTION", "The chat is not open yet, so no card was withdrawn. Ask again in a moment.");
                return chatCards.revoke(id);
              },
            },
        // get_onchain_history, get_address_profile: Etherscan, asked by the chat server (it holds the key and the Tor route).
        new HttpExplorerClient(withNetwork(new URL("/explorer", chatServerOrigin)), CHAT_TOKEN, fetchImpl),
        () => wallet.identity(),
      );
      controller.subscribe((review) => {
        void activityRecorder.record(review);
        core.changes.notify();
      });
      controller.onProposalPauseChanged(() => core.changes.notify());
      // A transfer that was with the wallet when the page closed has an unknown outcome: stop it.
      controller.recoverInterrupted();
      walletAdapter.onAccountsChanged(() => wallet.changes.notify());
      walletAdapter.onChainChanged(() => wallet.changes.notify());
      for (const r of controller.listReviews()) void activityRecorder.record(r);
      Object.assign(core, { walletAdapter, controller, registry, automations, limits, tokens });
      // A card expires when its time is up, so its chat line and the approval window say so at once.
      win.setInterval(() => {
        controller.expireDue();
        limits?.expireDue();
        automations.expireDue();
      }, 1000);
    } catch (error) {
      core.error = toErrorInfo(error).message;
    }
    // Rows the activity database could not take (the chat server was stopped) are sent again.
    win.setInterval(() => void activityRecorder.flush(), PAGE["web.activity_flush_s"] * 1000);
    core.changes.notify();
  }

  return {
    fetch: fetchImpl,
    storage,
    mcp,
    intentLayer,
    reader,
    documents,
    typedMessages,
    addressBook,
    reservedNames,
    /** Settings > Private words: kept by the chat server, which hides them from a hosted model. */
    privateWords: CHAT_TOKEN ? httpPrivateWords(new URL("/private-words", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl) : null,
    contacts,
    contactsSync,
    settings,
    automation,
    keys,
    debug,
    /** Debug mode only: each chat's turn records in .ethps-local/turns, through the chat server. */
    turnLog: CHAT_TOKEN ? httpTurnLog(new URL("/turns", DEFAULT_CHAT_URL).toString(), CHAT_TOKEN, fetchImpl) : null,
    requestStep: chatStep,
    model,
    /** Saved chats (general.db on the chat server); `changes` fires when one is saved or removed. */
    sessions: { store: chatStore, changes: createChanges() },
    activityRemote,
    activityRecorder,
    wallet,
    core,
    start,
    /** "none" unless MetaMask can send several payments in one all-or-nothing transaction here. */
    async batchSupport(): Promise<AtomicBatchSupport> {
      const controller = core.controller;
      if (!controller) return "none";
      try {
        return (await controller.getWalletInfo()).onExpectedNetwork ? await controller.batchSupport() : "none";
      } catch {
        return "none";
      }
    },
    /** The chat lends its cards to the revoke_proposal tool. */
    lendChatCards(port: ChatCardsPort): void {
      chatCards = port;
    },
    notice,
    toasts,
    /** Loads the page again: picking another network starts everything fresh on it (useNetworkMove). */
    reload: () => win.location.reload(),
    onAudit(listener: (event: AuditEvent) => void): () => void {
      auditListeners.add(listener);
      return () => auditListeners.delete(listener);
    },
    openChat,
    models,
    /** intent-v13's judge (absent in MCP mode): the chat also asks it before withdrawing a card (revoke_proposal). */
    judge,
    /** intent-v13: each judge call as it ends (debug mode's Agent communication tab). */
    onJudge(listener: (trace: JudgeTrace) => void): () => void {
      judgeListeners.add(listener);
      return () => judgeListeners.delete(listener);
    },
  };
}

export type Services = Awaited<ReturnType<typeof createServices>>;

/** The judge's model call as /judge returns it in debug mode (intent_judge.ask); null when absent or not that shape. */
function judgeCallOf(raw: unknown): JudgeModelCall | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as { duration_ms?: unknown; stop_reason?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; system?: unknown; prompt?: unknown; reply?: unknown };
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    ms: Math.round(n(c.duration_ms)),
    stopReason: s(c.stop_reason),
    tokens: [n(c.usage?.input_tokens), n(c.usage?.output_tokens)],
    system: s(c.system),
    prompt: s(c.prompt),
    reply: s(c.reply),
  };
}
