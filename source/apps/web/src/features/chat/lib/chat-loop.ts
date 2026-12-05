import { AGENT_TOOL_SPECS, modelView, type ToolResult } from "#packages/core/tools/index.js";
import { withoutContactChoices, type IntentObserver, type MessagePart } from "#packages/core/intent/index.js";
import { CHAT_SERVER_ORIGIN } from "../../../lib/config.js";

/**
 * One chat turn: model (Python /chat server, guardrails included) ↔ access-layer tools. Tool calls only
 * reach the AgentToolRegistry (read + propose); approval and signing stay with the user's wallet.
 */

export type Part =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; tool_call_id: string; content: string; is_error: boolean };
export type ConversationMessage = { role: "user" | "assistant" | "tool"; parts: Part[] };
export type ToolCall = Extract<Part, { type: "tool_call" }>;
export type Usage = { input_tokens: number; output_tokens: number };
export type InnerStep = { kind: "thought" | "call" | "result" | "note"; text: string; error?: boolean };

/** One entry of the server's timeline for a step (debug mode only); see Agent.step's `events`. */
export type ServerEvent =
  | {
      type: "guardrail";
      stage: "input" | "output";
      guardrail: string;
      outcome: "passed" | "blocked" | "crashed" | "not_run";
      reason?: string | null;
      duration_ms?: number;
    }
  | {
      type: "model_call";
      /** "repair": a second call after an answer of the wrong shape; "route": the call that chooses which instructions (skills) the answer gets. */
      purpose: "normal" | "repair" | "route";
      duration_ms: number;
      stop_reason: string;
      usage: Usage;
      /** E.g. a reply cut off at the token limit, or a nearly full context window. */
      warnings: string[];
      /** Steps inside the call the reply does not show: reasoning, why it was made (a repair), a provider's own calls and their results. */
      inner?: InnerStep[];
      /** An agent with skills: the optional skills this call carried, each with why, in plain words (agent_core/skills.py). */
      skills?: Record<string, string>;
      /** The routing call only: the skills it picked, in its order; `usable` false when its answer named none it may pick. */
      route?: { usable: boolean; skills: string[] };
      request: unknown;
      response: unknown;
    };

export type ChatStep = {
  decision: { action: "tool_call" | "final_response"; tool_calls: ToolCall[]; content?: string };
  /** A guardrail blocked this step. Sent in every mode. */
  blocked: boolean;
  /** The block was the topic check's (an off-topic message): the content is the refusal, worded as a reply. */
  off_topic?: boolean;
  /** "local": the hosted model failed and the local model answered (zkapi, fallback = "local"). */
  fallback?: "local";
  /** The private connection was down and the user allowed this message to go directly (#260). */
  sentDirectly?: boolean;
  /** Also sent in every mode, for older clients that check `stop_reason === "blocked"`. */
  stop_reason?: string;
  /** The step's final model reply: the answer, or the words that came with tool calls. */
  text: string;
  /** True when `text` is the server's (or page's) own message for a blocked or unusable step, not the model's. */
  server_text: boolean;
  /** The model's thinking, when it sent any. Never for a blocked or unusable step. */
  reasoning?: string;
  /** The provider stopped the reply early. */
  incomplete?: "max_tokens" | "refusal" | "other";
  /** The rest only with ETHPS_DEBUG=true. request_id is the #N in the server's log. */
  request_id?: number;
  duration_ms?: number;
  blocked_reason?: string | null;
  usage?: Usage;
  events?: ServerEvent[];
  exchange?: { request: unknown; response: unknown } | null;
  /** A saved contact's name in the message may mean something else: no model ran, the page asks (choices.ts). */
  collision?: unknown;
  /** Debug only: the user's messages as the model read them, with placeholders for private values (server.py). */
  model_saw?: string[];
};

/** Who chose a tool call: the model, the page (a button, an exact typed payment), or code on this device instead of the model. */
export type ToolCaller = "model" | "page" | "device";

/** What happened in a turn, for the debug view. `at` is milliseconds since the turn started. */
export type TraceEvent = { at: number } & TraceEventBody;
type TraceEventBody =
  /** The user's message, what went to the model for it (null: nothing did), and the kinds masked (null: not known yet; the
   *  chat server masks and reports what the model read in debug mode, `model_saw`, filled in by turn-flow.ts). */
  | { kind: "prompt"; original: string; sent: string | null; masked: readonly string[] | null }
  | { kind: "step"; request: number; toolChoice: ToolChoice; roundTripMs: number; response: ChatStep; pageWritten?: boolean }
  /** `toModel`: the tool result as the page sent it (the chat server masks private values before the model reads it); absent when it never goes to the model. */
  | { kind: "tool"; by?: ToolCaller; name: string; args?: string; toModel?: string; ok: boolean; errorCode?: string; message?: string; durationMs: number; proposalId?: string; walletRequestId?: string }
  /** `check`: a page check that changed the request or (`stops`) ended the turn. */
  | { kind: "loop"; message: string; check?: string; stops?: boolean }
  /** Where the turn's time went. `otherMs`: network, server and browser overhead. */
  | { kind: "turn_end"; durationMs: number; modelMs: number; guardrailMs: number; toolMs: number; otherMs: number; blocked: boolean; stopped?: boolean };

/** The chat server's routes, on ethps.toml ports.chat_server. */
export const DEFAULT_CHAT_URL = `${CHAT_SERVER_ORIGIN}/chat`;
export const DEFAULT_HEALTH_URL = `${CHAT_SERVER_ORIGIN}/health`;
/** Header carrying the chat server's shared secret (CHAT_TOKEN on the server, VITE_CHAT_TOKEN here). */
export const CHAT_TOKEN_HEADER = "X-Chat-Token";

function tokenHeaders(token: string): Record<string, string> {
  return token ? { [CHAT_TOKEN_HEADER]: token } : {};
}

/** Debug mode (ETHPS_DEBUG) only on the server's explicit `debug: true`; any failure means normal mode. */
export async function fetchDebugMode(
  url = DEFAULT_HEALTH_URL,
  fetchImpl: typeof fetch = fetch,
  token = "",
): Promise<boolean> {
  try {
    const response = await fetchImpl(url, { headers: tokenHeaders(token) });
    if (!response.ok) return false;
    const health = (await response.json()) as { debug?: unknown };
    return health.debug === true;
  } catch {
    return false;
  }
}

/**
 * How the chat server reaches the assistant's model (/health "model_route", LLM_PROXY_URL): "local"
 * (on this computer), "direct" (a model company, from the user's own internet address), "proxy"
 * (a model company, through the user's proxy), "zkapi" (the zkAPI client on this computer) or
 * "zkapi_proxy" (a zkAPI client elsewhere, through the user's proxy). Anything else, or no answer, is "unknown".
 */
export type ModelRoute = "local" | "direct" | "proxy" | "zkapi" | "zkapi_proxy" | "unknown";
const ROUTES: readonly ModelRoute[] = ["local", "direct", "proxy", "zkapi", "zkapi_proxy"];

export async function fetchModelRoute(url = DEFAULT_HEALTH_URL, fetchImpl: typeof fetch = fetch, token = ""): Promise<ModelRoute> {
  try {
    const response = await fetchImpl(url, { headers: tokenHeaders(token) });
    if (!response.ok) return "unknown";
    const route = ((await response.json()) as { model_route?: unknown }).model_route;
    return ROUTES.includes(route as ModelRoute) ? (route as ModelRoute) : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The note under the chat box: who can see the user's internet address when they chat. It never says
 * "anonymous": with a proxy, the API key still tells the model company which account sent a message.
 * Empty for "unknown" (the chat server's own messages already say when it cannot be reached).
 */
export function modelRouteNote(route: ModelRoute): string {
  switch (route) {
    case "local":
      return "The assistant's model runs on this computer, so it sends your messages to no model company.";
    case "direct":
      return "The assistant's model runs at a model company, which can see your internet address. To hide it, set LLM_PROXY_URL to a proxy such as Tor (see the README).";
    case "zkapi":
      return "Messages reach OpenRouter through the zkAPI client on this computer, paid with a short-lived key from a private deposit, so OpenRouter cannot tell which account asks. It can see your internet address unless the zkAPI client is set to use Tor.";
    case "zkapi_proxy":
      return "Messages reach OpenRouter through your proxy and the zkAPI client, paid with a short-lived key from a private deposit, so neither sees your internet address and OpenRouter cannot tell which account asks.";
    case "proxy":
      return "Messages reach the model company through your proxy, so it sees the proxy's address, not yours. Your API key still tells it which account sent them.";
    default:
      return "";
  }
}

/**
 * /health "private_connection" (#260): "off" (no proxy set), "ok", "down" (nothing can be sent privately), or
 * "unknown" (no answer, or an older chat server).
 */
export type PrivateConnection = "off" | "ok" | "down" | "unknown";

export async function fetchPrivateConnection(url = DEFAULT_HEALTH_URL, fetchImpl: typeof fetch = fetch, token = ""): Promise<PrivateConnection> {
  try {
    const response = await fetchImpl(url, { headers: tokenHeaders(token) });
    if (!response.ok) return "unknown";
    const state = ((await response.json()) as { private_connection?: unknown }).private_connection;
    return state === "off" || state === "ok" || state === "down" ? state : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Whether this page runs in the private browser window that `./ethps browser` opens (its URL carries
 * ?private_window=1). Remembered in this browser profile's own storage, never the chat server's: the private
 * window keeps it across reloads and new tabs, and the user's normal browser never has it. ServerStorage must
 * keep it in the browser (its `keep` list), or it moves it to the chat server, which every browser shares.
 */
export const PRIVATE_WINDOW_KEY = "ethps.private_window";

export function takePrivateWindow(search: string, storage: Pick<Storage, "getItem" | "setItem"> | null): boolean {
  const key = PRIVATE_WINDOW_KEY;
  if (new URLSearchParams(search).get("private_window") === "1") {
    try {
      storage?.setItem(key, "1");
    } catch {
      // Storage blocked: this load still counts.
    }
    return true;
  }
  try {
    return storage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Under the chat box when Tor is set up but this is the normal browser: MetaMask and the page's own requests show the user's address. */
export const PRIVATE_WINDOW_NOTE =
  "This is your normal browser, so MetaMask and some of this page's own requests show your internet address. Open the private window, where they go through your private connection.";

/** The warning under the chat box while the private connection is down: in plain words, before anything is sent. */
export const PRIVATE_CONNECTION_NOTE =
  "Your private connection is not working, so messages, links and wallet requests are not being sent: they would show your internet address. Each one asks before going without it.";

/**
 * With model.provider = "zkapi": whether the client answers like an OpenAI-compatible server (/health "zkapi").
 * "private_connection": a client on another machine could not be asked because the private connection is down
 * (#260); the private-connection note says so.
 */
export interface ZkapiClient {
  readonly client: "ok" | "unreachable" | "wrong" | "private_connection";
  readonly fallback: "local" | "none";
  /** With a client per kind of call (#298), the one `client` is about. */
  readonly lane?: ZkapiLane;
}

/** The zkAPI clients ETHPS can use with Tor (#298): each one's name and setting. */
type ZkapiLane = "chat" | "route" | "judge";
const ZKAPI_LANES: Record<ZkapiLane, { name: string; setting: string }> = {
  chat: { name: "The zkAPI client", setting: "model.zkapi.base_url" },
  route: { name: "The zkAPI client for routing", setting: "model.zkapi.route_base_url" },
  judge: { name: "The zkAPI client for the intent judge", setting: "model.zkapi.judge_base_url" },
};

/** Null for any other model, an older server or no answer: the page then says nothing about the client. */
export async function fetchZkapiClient(url = DEFAULT_HEALTH_URL, fetchImpl: typeof fetch = fetch, token = ""): Promise<ZkapiClient | null> {
  try {
    const response = await fetchImpl(url, { headers: tokenHeaders(token) });
    if (!response.ok) return null;
    const zkapi = ((await response.json()) as { zkapi?: { client?: unknown; fallback?: unknown; lane?: unknown } }).zkapi;
    if (zkapi?.client !== "ok" && zkapi?.client !== "unreachable" && zkapi?.client !== "wrong" && zkapi?.client !== "private_connection") return null;
    const lane = zkapi.lane === "route" || zkapi.lane === "judge" ? zkapi.lane : undefined;
    return { client: zkapi.client, fallback: zkapi.fallback === "none" ? "none" : "local", ...(lane ? { lane } : {}) };
  } catch {
    return null;
  }
}

/** The warning under the chat box while the zkAPI client is down or wrong, before any message is sent. */
export function zkapiClientNote(zkapi: ZkapiClient | null): string {
  // Not the client's fault: "start zkapi-clientd" would send the user the wrong way.
  if (!zkapi || zkapi.client === "ok" || zkapi.client === "private_connection") return "";
  const { name, setting } = ZKAPI_LANES[zkapi.lane ?? "chat"];
  const problem = zkapi.client === "unreachable" ? `${name} does not answer` : `Something else answers where ${name.charAt(0).toLowerCase()}${name.slice(1)} should be (it is not an OpenAI-compatible server)`;
  const outcome = zkapi.fallback === "local" ? "Messages will be answered by the model on this computer, which can take a minute or more." : "Messages will fail until it is fixed.";
  return `${problem}. ${outcome} Start zkapi-clientd, or check ${setting} in ethps.local.toml.`;
}

/**
 * `stop`: the user pressed Stop; the request is aborted and the step throws TurnStoppedError.
 * `options.allowDirect`: the user clicked "Send without hiding my address" for this message (#260).
 * `options.checkOnly`: the chat server runs no model and only says which saved names the newest message asks
 * about (ChatStep.collision).
 */
/**
 * "finish": the request after the last tool round, which offers only proposals and questions (the chat server's
 * agent.finishing_tool), so a model that read the request right still makes its card (#554). "none": no tools.
 */
export type ToolChoice = "auto" | "none" | "finish";
export type RequestStep = (messages: ConversationMessage[], toolChoice: ToolChoice, stop?: AbortSignal, options?: StepOptions) => Promise<ChatStep>;
export interface StepOptions {
  readonly allowDirect?: boolean;
  readonly checkOnly?: boolean;
  /** When the user sent the turn's message, by this page's clock (sentAtOf): the model reads it on the message (#554). */
  readonly sentAt?: string;
}

const two = (n: number) => String(n).padStart(2, "0");
/**
 * When a message was sent, as the chat server reads it (packages/agent/agent_core/untrusted.py SENT_AT): the weekday,
 * the date and the time in this browser's local time, "Thursday 2026-12-03 13:41". The page's clock, as get_current_time
 * reads it, so the person using the page decides today's date (#450).
 */
export function sentAtOf(d: Date): string {
  const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
  return `${weekday} ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The user pressed Stop while this turn ran. */
export class TurnStoppedError extends Error {
  override readonly name = "TurnStoppedError";
  constructor() {
    super("The user stopped the reply.");
  }
}

/** What the page says after Stop. It is the page's message, not the model's. */
/** The model answered with no words and called no tool. */
export const NO_RESPONSE = "I could not produce a response.";
export const TURN_STOPPED ="Stopped. The assistant will not see this message or its unfinished reply, so send it again if you still want it.";

/**
 * A turn whose first step is a fixed tool call written by the trusted page, not chosen by the model:
 * used when the user clicked a code-built button whose meaning is exact ("Pay 0.80 ETH to 0x…").
 * The call still goes through the registry, every access-layer check and the intent layer; later
 * steps (the model's summary of the result) go to `step` as usual.
 */
export function withFirstToolCall(step: RequestStep, name: string, args: Record<string, unknown>): RequestStep {
  let used = false;
  const wrapped: RequestStep = async (messages, toolChoice, stop, options) => {
    if (used || toolChoice === "none") return step(messages, toolChoice, stop, options);
    used = true;
    const toolCalls: ToolCall[] = [{ type: "tool_call", id: `ui-${Date.now()}-0`, name, arguments: JSON.stringify(args) }];
    return { decision: { action: "tool_call", tool_calls: toolCalls }, blocked: false, text: "", server_text: false, [PAGE_WRITTEN]: true } as ChatStep;
  };
  return wrapped;
}

/**
 * Marks a step the trusted page wrote itself. A Symbol cannot come out of JSON, so neither the chat
 * server nor the model can mark a step: a tool-call id could be copied from the conversation.
 */
export const PAGE_WRITTEN: unique symbol = Symbol("page-written");
export type Dispatch = (name: string, argumentsJson: string) => Promise<ToolResult>;

/** The chat server is unreachable or its model failed (502/503/504): the page points to Direct. */
export class ModelUnavailableError extends Error {
  override readonly name = "ModelUnavailableError";
}

const MODEL_UNAVAILABLE_STATUSES = new Set([502, 503, 504]);

/**
 * The private connection (Tor, LLM_PROXY_URL) is not working, so the chat server sent nothing (#260). The
 * user sees plain words: they may not know what Tor is. "unreachable": it works but could not reach the AI service.
 */
export class PrivateConnectionError extends Error {
  override readonly name = "PrivateConnectionError";
  constructor(readonly reason: "down" | "unreachable") {
    super(reason === "down" ? PRIVATE_CONNECTION_DOWN : PRIVATE_CONNECTION_UNREACHABLE);
  }
}

export const PRIVATE_CONNECTION_DOWN =
  "The private connection that hides your internet address from the AI company is not working, so your message was not sent. Retry in a moment, or send it without hiding your address.";
export const PRIVATE_CONNECTION_UNREACHABLE =
  "Your private connection works, but it could not reach the AI service just now, so your message was not sent. Try again in a moment, or send it without hiding your address.";
/** After a message the user let go directly: never silent. */
export const SENT_DIRECTLY_NOTE =
  "That message was sent without hiding your address: the AI company could see your internet address. Later messages use the private connection again.";

export function httpRequestStep(url = DEFAULT_CHAT_URL, fetchImpl: typeof fetch = fetch, token = "", extraBody: Record<string, unknown> = {}): RequestStep {
  return async (messages, toolChoice, stop, options) => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...tokenHeaders(token) },
        body: JSON.stringify({ messages, tool_choice: toolChoice, ...extraBody, ...(options?.allowDirect ? { allowDirect: true } : {}), ...(options?.checkOnly ? { check_only: true } : {}), ...(options?.sentAt ? { sent_at: options.sentAt } : {}) }),
        // Aborting closes the connection, and the chat server then cancels the model's work.
        ...(stop ? { signal: stop } : {}),
      });
    } catch {
      if (stop?.aborted) throw new TurnStoppedError();
      throw new ModelUnavailableError(CHAT_SERVER_UNREACHABLE);
    }
    let result: (ChatStep & { error?: unknown }) | null = null;
    try {
      result = (await response.json()) as ChatStep & { error?: unknown };
    } catch {
      result = null;
    }
    if (stop?.aborted) throw new TurnStoppedError();
    const failed = result as { code?: unknown; reason?: unknown } | null;
    if (response.status === 503 && failed?.code === "PRIVATE_CONNECTION") {
      throw new PrivateConnectionError(failed.reason === "unreachable" ? "unreachable" : "down");
    }
    if (!response.ok || result === null) {
      const serverMessage = typeof result?.error === "string" && result.error.trim() ? result.error.trim().slice(0, 300) : "";
      const message = serverMessage || chatStatusMessage(response.status);
      throw MODEL_UNAVAILABLE_STATUSES.has(response.status) ? new ModelUnavailableError(message) : new Error(message);
    }
    return result;
  };
}

export const CHAT_SERVER_UNREACHABLE =
  "Could not reach the chat server. Check that it is running, then send your message again.";

/** What an HTTP status from the chat server means for the user, when it sent no message of its own. */
export function chatStatusMessage(status: number): string {
  if (status === 403) return "The chat server refused this page. Check that CHAT_TOKEN and VITE_CHAT_TOKEN match, then reload.";
  if (status === 404) return "The chat server did not recognise this request. Check that the chat server is the version that comes with this page, then reload.";
  if (status === 502 || status === 503 || status === 504) return "The AI model did not answer. Check that the model server is running, then send your message again.";
  if (status >= 500) return "The chat server hit an unexpected error. Send your message again; if it keeps happening, restart the chat server.";
  if (status >= 200 && status < 300) return "The chat server sent a reply that could not be read. Send your message again.";
  return "The chat server could not handle this request. Reload the page and send your message again.";
}

export interface TurnResult {
  readonly turnId: string;
  readonly answer: string;
  /** The chat server asks about a saved contact's name first (ChatStep.collision); there is no answer. */
  readonly collision?: unknown;
  readonly toolCalls: readonly ToolCall[];
  readonly toolResults: readonly ToolResult[];
  readonly blocked: boolean;
  /** Blocked by the topic check: kept out of the conversation like any block, but not a safety refusal. */
  readonly offTopic?: boolean;
  /** Debug mode only: each step's last model request and response. */
  readonly exchanges: readonly unknown[];
  readonly proposalIds: readonly string[];
  /** Proposals withdrawn because the turn ended blocked or stopped. */
  readonly withdrawnProposalIds: readonly string[];
  /** MetaMask wallet requests this turn created (from propose_* automation results). */
  readonly walletRequestIds: readonly string[];
  /** Wallet requests withdrawn because the turn ended blocked or stopped. */
  readonly withdrawnWalletRequestIds: readonly string[];
  /** The user pressed Stop: the turn left the conversation and what it set up was withdrawn. */
  readonly stopped?: boolean;
  /** The hosted model failed and the local model answered at least one step: the chat says so. */
  readonly usedLocalModel?: boolean;
  /** At least one step went without the private connection, as the user allowed (#260): the chat says so. */
  readonly sentDirectly?: boolean;
}

/** What joins the conversation as a turn runs, for the chat's saved entries (sessions/lib/entries.ts). */
export type TurnEvent =
  /** The user's message as the model gets it. */
  | { kind: "user"; text: string }
  /** Tool calls as the conversation keeps them. `step`: the model's reply (null for calls the page made). */
  | { kind: "calls"; calls: ToolCall[]; by: "model" | "page"; step: ChatStep | null }
  | { kind: "result"; callId: string; ok: boolean; result: unknown; forModel: unknown }
  /** The answer as the conversation keeps it. */
  | { kind: "answer"; text: string; by: "model" | "page"; step: ChatStep | null };

export interface TurnOptions {
  /** ethps.toml agent.max_tool_rounds (the page passes it; 4 when left out). */
  readonly maxToolRounds?: number;
  /** Extra calls in one reply get an error, not run: one reply cannot open any number of proposals. */
  readonly maxToolCallsPerRound?: number;
  /** Called for every proposal of a blocked or stopped turn, so nothing it set up stays approvable. */
  readonly withdrawProposal?: (proposalId: string, why: TurnEnd) => boolean;
  /** Like withdrawProposal, for the MetaMask requests of a turn that ends blocked or stopped. */
  readonly withdrawWalletRequest?: (requestId: string, why: TurnEnd) => boolean;
  /**
   * The Stop button. The running request is aborted; a tool call already running finishes first, so
   * whatever it set up is withdrawn with the rest. The turn then ends as if it never happened.
   */
  readonly stop?: AbortSignal;
  /** Gets each part of the turn as it joins the conversation. */
  readonly record?: (event: TurnEvent) => void;
  /** The debug view's timeline. Its errors never break the turn. */
  readonly trace?: (event: TraceEvent) => void;
  /** Gets the user's own words and every tool result; without it every proposed value is refused. */
  readonly intent?: IntentObserver;
  readonly turnId?: string;
  /** Typed vs pasted parts of the message. */
  readonly parts?: readonly MessagePart[];
  /** The user clicked "Send without hiding my address": every step of this turn may go directly (#260). */
  readonly allowDirect?: boolean;
  /** The message as the intent layer reads it, when the model's text differs (pasted parts marked); `parts` add up to it. */
  readonly intentText?: string;
  /** The page has its own questions about the message: the first request runs no model and returns the server's. */
  readonly checkOnly?: boolean;
  /** When the user sent the message (sentAtOf); the page's clock now when left out. The same on every step of the turn. */
  readonly sentAt?: string;
  /**
   * Before a step's calls run: the page may prepare for them (several payments asked of the judge in one call). The
   * returned function runs once the step's calls have run.
   */
  readonly beforeCalls?: (calls: readonly ToolCall[]) => Promise<() => void>;
}

/** Why a turn's proposals are withdrawn. */
export type TurnEnd = "blocked" | "stopped" | "failed";

/**
 * Appends the turn to `messages` in place, and reports each part to `options.record`. A blocked or
 * stopped turn stays in `messages`: the caller decides from the result what the model gets next time.
 * After the last tool round, one request offers only proposals and questions ("finish"), and its calls run in one
 * more round; after that, tools are off so the model must answer. A step whose calls all leave a card or a question
 * for the user ends the turn there, with the words that came with them if any (closesTurn), without another request.
 */
export async function runChatTurn(
  messages: ConversationMessage[],
  text: string,
  requestStep: RequestStep,
  dispatch: Dispatch | null,
  options: TurnOptions = {},
): Promise<TurnResult> {
  const maxToolRounds = options.maxToolRounds ?? 4;
  const maxToolCallsPerRound = options.maxToolCallsPerRound ?? 10;
  const turnId = options.turnId ?? globalThis.crypto.randomUUID();
  let transferCards = 0; // this turn's transfer cards, against the requests of the user's message (requestsIn)
  messages.push({ role: "user", parts: [{ type: "text", text }] });
  const sentAt = options.sentAt ?? sentAtOf(new Date());
  const record = (event: TurnEvent) => options.record?.(event);
  record({ kind: "user", text });
  // The intent layer is local: it gets the user's own words.
  options.intent?.observeUserMessage(turnId, options.intentText ?? text, options.parts);
  const toolResults: ToolResult[] = [];
  const toolCalls: ToolCall[] = [];
  const proposalIds: string[] = [];
  const walletRequestIds: string[] = [];
  const exchanges: unknown[] = [];
  let usedLocalModel = false;
  let sentDirectly = false;

  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const time = { model: 0, guardrail: 0, tool: 0 };
  const trace = (event: TraceEventBody) => {
    try {
      options.trace?.({ at: elapsed(), ...event });
    } catch {
      /* the debug view never breaks a turn */
    }
  };
  trace({ kind: "prompt", original: text, sent: text, masked: null });
  const stop = options.stop;
  // Stop: the turn leaves the conversation like a blocked one, and what it set up is withdrawn.
  const stopTurn = (): TurnResult => {
    trace({ kind: "loop", message: "stopped by the user: the turn stays out of the conversation" });
    options.intent?.forgetTurn(turnId);
    const withdrawn = withdrawAll("stopped");
    const durationMs = elapsed();
    const model = Math.round(time.model);
    const guardrail = Math.round(time.guardrail);
    trace({ kind: "turn_end", durationMs, blocked: false, stopped: true, modelMs: model, guardrailMs: guardrail, toolMs: time.tool, otherMs: Math.max(0, durationMs - model - guardrail - time.tool) });
    return { turnId, answer: TURN_STOPPED, toolCalls, toolResults, blocked: false, stopped: true, exchanges, proposalIds, walletRequestIds, ...withdrawn };
  };
  const withdrawAll = (why: TurnEnd) => ({
    withdrawnProposalIds: options.withdrawProposal
      ? withdrawEach(proposalIds, (id) => options.withdrawProposal!(id, why), "proposal", "already final or rejected by checks", trace)
      : [],
    withdrawnWalletRequestIds: options.withdrawWalletRequest
      ? withdrawEach(walletRequestIds, (id) => options.withdrawWalletRequest!(id, why), "wallet request", "already with your wallet or final", trace)
      : [],
  });
  const run = (name: string, args: string): Promise<ToolResult> =>
    dispatch
      ? dispatch(name, args)
      : Promise.resolve({ ok: false, error: { code: "WALLET_NOT_CONNECTED", message: "No wallet account is connected, so the assistant cannot read your wallet. Connect your wallet, then ask again." } });

  let requests = 0;
  const request = async (toolChoice: ToolChoice): Promise<ChatStep> => {
    if (toolChoice === "finish") {
      trace({
        kind: "loop",
        message: `last allowed tool round (${maxToolRounds}) used: only proposals and questions are offered, so the model can still finish`,
        check: "Tool round limit",
      });
    }
    if (toolChoice === "none") {
      trace({
        kind: "loop",
        message: maxToolRounds > 0
          ? `last allowed tool round (${maxToolRounds}) used: tools are off for this request, so the model must answer`
          : "tools are off for this turn (maxToolRounds is 0)",
        check: "Tool round limit",
      });
    }
    const outgoing = messages.slice();
    if (stop?.aborted) throw new TurnStoppedError();
    const requested = performance.now();
    const checkOnly = requests === 0 && options.checkOnly;
    const stepOptions: StepOptions = { sentAt, ...(options.allowDirect ? { allowDirect: true } : {}), ...(checkOnly ? { checkOnly: true } : {}) };
    const response = await requestStep(outgoing, toolChoice, stop, stepOptions);
    if (stop?.aborted) throw new TurnStoppedError(); // an answer that came in after Stop is not used
    if (response.exchange) exchanges.push(response.exchange);
    if (response.fallback === "local") usedLocalModel = true;
    if (response.sentDirectly === true) sentDirectly = true;
    for (const event of response.events ?? []) {
      if (event.type === "model_call") time.model += event.duration_ms;
      else time.guardrail += event.duration_ms ?? 0;
    }
    const pageWritten = (response as ChatStep & { [PAGE_WRITTEN]?: true })[PAGE_WRITTEN] === true;
    trace({ kind: "step", request: ++requests, toolChoice, roundTripMs: Math.round(performance.now() - requested), response, ...(pageWritten ? { pageWritten } : {}) });
    return response;
  };

  let step: ChatStep;
  let closed = false;
  try {
    step = await request(maxToolRounds > 0 ? "auto" : "none");
    // The user's message stays: their answer, sent next, says how the server reads it.
    if (step.collision !== undefined) {
      return { turnId, answer: "", collision: step.collision, toolCalls, toolResults, blocked: false, exchanges, proposalIds, walletRequestIds, withdrawnProposalIds: [], withdrawnWalletRequestIds: [] };
    }
    // maxToolRounds rounds of any tools, then one finishing round whose calls are proposals or questions only.
    for (let round = 1; round <= maxToolRounds + 1 && step.decision.action === "tool_call"; round++) {
      const calls = step.decision.tool_calls;
      // Calls the page wrote (a button, an exact typed payment), not the model: the debug flowchart says so.
      const pageWritten = (step as ChatStep & { [PAGE_WRITTEN]?: true })[PAGE_WRITTEN] === true;
      toolCalls.push(...calls);
      // The words that came with the calls stay with them, as the saved chat keeps them (entries.ts toMessages).
      const words = step.server_text ? "" : step.text;
      messages.push({ role: "assistant", parts: words ? [{ type: "text", text: words }, ...calls] : calls });
      record({ kind: "calls", calls, by: pageWritten ? "page" : "model", step });
      const results: Part[] = [];
      const outcomes: ToolResult[] = [];
      let more = false;
      const done = (await options.beforeCalls?.(calls.slice(0, maxToolCallsPerRound))) ?? (() => {});
      try {
        for (const [index, call] of calls.entries()) {
          // A call already running finishes (what it sets up is then withdrawn); the next one does not start.
          if (stop?.aborted) throw new TurnStoppedError();
          const toolStarted = performance.now();
          // Every call still gets a result (model APIs expect one per call id); extra ones are not run.
          const tooMany: ToolResult | null =
            index >= maxToolCallsPerRound
              ? { ok: false, error: { code: "UNSUPPORTED_ACTION", message: `Only ${maxToolCallsPerRound} tool calls are run per step, so this one was not run. Ask for it again in the next step.` } }
              : null;
          // The model gets the registry's result, minus contact suggestions.
          const result = tooMany ?? (await run(call.name, call.arguments));
          const forModel = tooMany ?? modelView(call.name, withoutContactChoices(result)); // shortened to what the model answers with (#317)
          outcomes.push(result);
          const durationMs = Math.round(performance.now() - toolStarted);
          // A card, and more payments in the user's message without one: say so, and the turn stays open (#554).
          const card = call.name === "propose_transfer" && result !== null && createdProposalIds(result).length > 0;
          if (card) transferCards++;
          const left = card ? (options.intent?.requestsIn?.(turnId) ?? 0) - transferCards : 0;
          if (left > 0) more = true;
          const content = JSON.stringify(left > 0 && forModel.ok ? { ...forModel, next: moreRequests(left) } : forModel, bigintAsText);
          time.tool += durationMs;
          let proposalId: string | null = null;
          let walletRequestId: string | null = null;
          if (result) {
            toolResults.push(result);
            options.intent?.observeToolResult(turnId, call.name, result, call.arguments);
            const ids = createdProposalIds(result);
            proposalId = ids[0] ?? null;
            for (const id of ids) if (!proposalIds.includes(id)) proposalIds.push(id);
            walletRequestId = createdWalletRequestId(result);
            if (walletRequestId !== null) walletRequestIds.push(walletRequestId);
          }
          trace({
            kind: "tool", by: pageWritten ? "page" : "model", name: call.name, ok: forModel.ok, durationMs, toModel: content,
            args: call.arguments,
            ...(forModel.ok ? {} : { errorCode: forModel.error.code, message: forModel.error.message }),
            ...(proposalId === null ? {} : { proposalId }),
            ...(walletRequestId === null ? {} : { walletRequestId }),
          });
          results.push({ type: "tool_result", tool_call_id: call.id, content, is_error: !forModel.ok });
          record({ kind: "result", callId: call.id, ok: forModel.ok, result: JSON.parse(JSON.stringify(result, bigintAsText)), forModel: JSON.parse(content) });
        }
      } finally {
        done();
      }
      messages.push({ role: "tool", parts: results });
      if (!more && closesTurn(calls, outcomes, step)) {
        trace({ kind: "loop", message: "closing round skipped: every call left a card or a question for the user, so the words that came with the calls are the answer" });
        closed = true;
        break;
      }
      step = await request(round < maxToolRounds ? "auto" : round === maxToolRounds ? "finish" : "none");
    }
  } catch (error) {
    if (error instanceof TurnStoppedError) return stopTurn();
    // A turn that failed part way (the model or the chat server did not answer) ends like a stopped one: what it
    // set up is withdrawn, so no card stands next to the error, and its values no longer count.
    trace({ kind: "loop", message: "the turn failed: what it set up is withdrawn" });
    options.intent?.forgetTurn(turnId);
    const { withdrawnProposalIds, withdrawnWalletRequestIds } = withdrawAll("failed");
    // error-message-ok: the same error rethrown with a count; the caller words it as before
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { withdrawn: withdrawnProposalIds.length + withdrawnWalletRequestIds.length });
  }

  const blocked = step.blocked === true;
  let answer: string;
  if (closed) {
    // The words are already in the conversation, with the calls: no separate answer message.
    answer = step.text;
    record({ kind: "answer", text: "", by: "model", step: null });
  } else if (step.decision.action === "tool_call") {
    trace({ kind: "loop", message: "the model still asked for tools after tools were turned off; the turn ends without an answer", check: "Tool round limit", stops: true });
    answer = "I couldn't complete this request. Please try again.";
  } else {
    // No words after tool calls is a reply (the calls' cards, or an ask_clarification card, say it); no words and no
    // calls is not.
    answer = step.decision.content || (toolCalls.length ? "" : NO_RESPONSE);
    if (!blocked) {
      if (answer) messages.push({ role: "assistant", parts: [{ type: "text", text: answer }] });
      record({ kind: "answer", text: answer, by: "model", step });
    }
  }
  // A blocked turn stays out of the conversation, or the blocked content (e.g. an injected tool
  // result) would be resent, and blocked, on every later turn.
  if (blocked) {
    trace({ kind: "loop", message: "turn blocked: it stays out of the conversation, so the blocked content is not sent again" });
    // Values the blocked turn put in front of the model (its message, document facts) no longer count.
    options.intent?.forgetTurn(turnId);
  }
  const { withdrawnProposalIds, withdrawnWalletRequestIds } = blocked ? withdrawAll("blocked") : { withdrawnProposalIds: [], withdrawnWalletRequestIds: [] };
  const durationMs = elapsed();
  const model = Math.round(time.model);
  const guardrail = Math.round(time.guardrail);
  trace({
    kind: "turn_end", durationMs, blocked, modelMs: model, guardrailMs: guardrail, toolMs: time.tool,
    otherMs: Math.max(0, durationMs - model - guardrail - time.tool),
  });
  const created = { proposalIds, withdrawnProposalIds, walletRequestIds, withdrawnWalletRequestIds };
  const offTopic = blocked && step.off_topic === true ? { offTopic: true } : {};
  const local = usedLocalModel ? { usedLocalModel } : {};
  const direct = sentDirectly ? { sentDirectly } : {};
  return { turnId, answer, toolCalls, toolResults, blocked, exchanges, ...created, ...local, ...direct, ...offTopic };
}

/**
 * Withdraws everything of one kind a blocked turn set up. One failure must not leave the others
 * standing. Returns the ids withdrawn; one that failed or threw is not counted, so the caller can
 * compare the result with `ids`.
 */
function withdrawEach(
  ids: readonly string[],
  withdraw: (id: string) => boolean,
  what: string,
  whyNot: string,
  trace: (event: TraceEventBody) => void,
): string[] {
  const withdrawn: string[] = [];
  for (const id of ids) {
    try {
      if (withdraw(id)) {
        withdrawn.push(id);
        trace({ kind: "loop", message: `withdrew ${what} ${id}` });
      } else {
        trace({ kind: "loop", message: `${what} ${id} not withdrawn: ${whyNot}` });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      trace({ kind: "loop", message: `could not withdraw ${what} ${id}: ${reason}` });
    }
  }
  return withdrawn;
}

/** The proposal IDs a propose_* result created: its review's, every one of a batch payment, or a limit-order card's. */
export function createdProposalIds(result: ToolResult): string[] {
  if (!result.ok || typeof result.result !== "object" || result.result === null) return [];
  const r = result.result as { review?: { proposalId?: unknown }; proposalIds?: unknown; status?: unknown; proposalId?: unknown; alreadyOpen?: unknown };
  // An open card returned again belongs to the turn that made it: this turn neither shows nor withdraws it.
  if (r.alreadyOpen === true) return [];
  const ids = Array.isArray(r.proposalIds) ? r.proposalIds : r.status === "awaiting_user_approval" && r.review === undefined ? [r.proposalId] : [r.review?.proposalId];
  return ids.filter((id): id is string => typeof id === "string");
}

/**
 * MetaMask wallet requests whose plain result (a card waiting for the user in the wallet) ends the turn like a
 * proposal card. The smart-account upgrade is not one: the model may still have the card the user asked for to make.
 */
const WALLET_REQUEST_CARDS: ReadonlySet<string> = new Set([
  "propose_scheduled_payment",
  "propose_recurring_payment",
  "propose_stream_payment",
  "propose_spending_budget",
  "propose_agent_spend_limit",
  "propose_revoke_permission",
  "propose_panic_button",
]);

/** Tools whose call is the model's last step once it worked: a card for the user (tool-specs.ts kind "proposal") or the page's question card. */
const CLOSING_TOOLS: ReadonlySet<string> = new Set([...AGENT_TOOL_SPECS.filter((s) => s.kind === "proposal").map((s) => s.name), ...WALLET_REQUEST_CARDS, "ask_clarification"]);

/**
 * Whether a step ends the turn without another model request: the model wrote its words with the calls (the
 * output guardrails checked them with the step), and every call is a closing tool whose result now waits on the
 * user. Anything else gets the next round, so the model can answer from the result: a read, a refusal, the access
 * layer's own questions, an automatic payment, a card that was already open, the smart-account upgrade, a blocked
 * step or one without words. A permission card on a plain account ends it too: the card offers the upgrade itself.
 */
/** What the model is told when the user's message has payments left without a card (IntentLayer.openRequests). No values. */
export function moreRequests(left: number): string {
  return `The user's message asks for ${left} more payment${left === 1 ? "" : "s"} with no card yet: call propose_transfer for ${left === 1 ? "it" : "each"} now, in this reply.`;
}

export function closesTurn(calls: readonly ToolCall[], results: readonly ToolResult[], step: ChatStep): boolean {
  // The card or question card is the reply: words that came with the calls are shown with them, and none are needed.
  // Before #554 a step without words took one more model call only to say what the card says.
  if (step.blocked || step.server_text || step.incomplete) return false;
  return calls.every((call, i) => CLOSING_TOOLS.has(call.name) && waitsOnUser(call.name, results[i]));
}

function waitsOnUser(name: string, result: ToolResult | undefined): boolean {
  if (!result?.ok || typeof result.result !== "object" || result.result === null) return false;
  const r = result.result as { status?: unknown; alreadyOpen?: unknown; canProceed?: unknown };
  if (name === "ask_clarification") return r.status === "asked";
  if (WALLET_REQUEST_CARDS.has(name)) return r.status === "awaiting_user_in_wallet";
  return r.status === "awaiting_user_approval" && r.alreadyOpen !== true && r.canProceed !== false;
}

/** Said by the page when the hosted model failed and the local model answered (zkapi, fallback = "local"). */
export const LOCAL_FALLBACK_NOTE =
  "The zkAPI client could not be reached, so the model on this computer answered instead. It is slower and may not prepare every payment. Check that zkapi-clientd is running and funded, then send your message again for the full assistant.";

/** The request ID in a propose_* automation result that created a MetaMask wallet request, or null. */
function createdWalletRequestId(result: ToolResult): string | null {
  if (!result.ok || typeof result.result !== "object" || result.result === null) return null;
  const outcome = result.result as { status?: unknown; requestId?: unknown };
  return outcome.status === "awaiting_user_in_wallet" && typeof outcome.requestId === "string" ? outcome.requestId : null;
}

/** JSON.stringify replacer: automation results hold amounts as bigints, which JSON cannot write. */
export function bigintAsText(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
