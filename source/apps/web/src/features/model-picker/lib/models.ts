/**
 * The model picker's logic, with no React and no network (model-picker.ts does those).
 *
 * A model is named by a ref: a local model (an Ollama tag or a .gguf file), a hosted model (an OpenRouter id,
 * reached through OpenRouter, the zkAPI client, a company's own API with the user's key or, for Claude models in
 * development, the Claude CLI: the user's choice of route, app-wide; each route offers only what it runs,
 * routeModels), or the app-wide model itself when the picker cannot run it by name. Each chat keeps its own pick: the
 * ref with its effort (hosted) or thinking (local), as the chat server reads it (packages/agent/model_picker.py). The
 * lists (pinned models, added ids, efforts, the route) are app-wide, saved under MODELS_KEY.
 */

export type LocalProvider = "ollama" | "llama_cpp";
/** A company's own API, with the user's key: it runs that company's models only, by its own ids (DIRECT). */
export type DirectRoute = "anthropic" | "openai" | "gemini";
/** How hosted models are reached: OpenRouter, the zkAPI client, "claude_cli" (development only, CLI_MODELS), or directly. */
export type CloudRoute = "openrouter" | "zkapi" | "claude_cli" | DirectRoute;
/** The routes that take the user's own API key (saved on the chat server). */
export type KeyRoute = "openrouter" | DirectRoute;
export const ROUTE_NAME: Readonly<Record<CloudRoute, string>> = {
  openrouter: "OpenRouter",
  zkapi: "zkAPI",
  claude_cli: "Claude CLI",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
};
export type PickProvider = LocalProvider | CloudRoute;

/** Each direct route: the OpenRouter vendor its models are listed under, and the company's own id for one. */
const DIRECT: Readonly<Record<DirectRoute, { readonly vendor: string; readonly id: (model: string) => string }>> = {
  anthropic: { vendor: "anthropic", id: (m) => m.replaceAll(".", "-") }, // claude-haiku-5.5 is claude-haiku-5-5
  openai: { vendor: "openai", id: (m) => m },
  gemini: { vendor: "google", id: (m) => m },
};
export const isDirect = (route: string): route is DirectRoute => Object.hasOwn(DIRECT, route);
export const isKeyRoute = (route: CloudRoute): route is KeyRoute => route === "openrouter" || isDirect(route);
/** Gemini thinks as each model needs, and the Claude CLI uses ethps.toml's effort: neither takes one per model. */
export const takesEffort = (route: CloudRoute): boolean => route !== "claude_cli" && route !== "gemini";

export type ModelRef =
  | { readonly kind: "local"; readonly provider: LocalProvider; readonly id: string }
  | { readonly kind: "cloud"; readonly id: string }
  // The app-wide model (ethps.toml [model]) when it is one the picker cannot name a pick for, such as a running
  // OpenAI-compatible local server. Picking it puts the chat back on the app-wide model (no pick of its own).
  | { readonly kind: "app"; readonly id: string; readonly local: boolean };

/** OpenRouter's reasoning efforts that ETHPS offers. */
export const EFFORTS = ["low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];
export const DEFAULT_EFFORT: Effort = "low";
export const EFFORT_LABEL: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High" };

/** What /chat and /judge get as "model", and what a chat keeps (chats_db). */
export type ModelPick = {
  readonly provider: PickProvider;
  readonly id: string;
  readonly effort?: Effort;
  readonly think?: boolean;
};

export const MAX_PINS = 5;
const DEFAULT_LOCAL_PINS = 3;

/** Hosted models offered without typing an id, by company. Ids as OpenRouter lists them (checked on its /models). */
export const CLOUD_GROUPS: readonly {
  readonly company: string;
  readonly models: readonly { readonly id: string; readonly name: string }[];
}[] = [
  {
    company: "Anthropic",
    models: [
      { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
      { id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
      { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5" },
    ],
  },
  {
    company: "OpenAI",
    models: [
      { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol" },
      { id: "openai/gpt-6.1-terra", name: "GPT-6.1 Terra" },
      { id: "openai/gpt-6-luna", name: "GPT-6 Luna" },
    ],
  },
  {
    company: "Google",
    models: [
      { id: "google/gemini-4-neon", name: "Gemini 4 Neon" },
      { id: "google/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    ],
  },
];
const LISTED = CLOUD_GROUPS.flatMap((g) => g.models.map((m) => m.id));
/** The hosted models the Claude CLI route runs, with the CLI's own name for each. */
export const CLI_MODELS: Readonly<Record<string, string>> = {
  "anthropic/claude-opus-5.5": "opus",
  "anthropic/claude-sonnet-5.5": "sonnet",
  "anthropic/claude-haiku-5.5": "haiku",
};
/** The hosted model a Claude CLI model name means ("haiku", "claude-haiku-5-5", ...), by its family; null for none. */
export const cloudOfCli = (cli: string): string | null => {
  const family = /opus|sonnet|haiku/i.exec(cli)?.[0]?.toLowerCase();
  return Object.keys(CLI_MODELS).find((id) => CLI_MODELS[id] === family) ?? null;
};

const DEFAULT_CLOUD_PINS: readonly ModelRef[] = [
  { kind: "cloud", id: "anthropic/claude-haiku-5.5" },
  { kind: "cloud", id: "openai/gpt-6-luna" },
];

// ---- refs ----

export const refKey = (ref: ModelRef): string => (ref.kind === "local" ? `${ref.provider}:${ref.id}` : `${ref.kind}:${ref.id}`);
export const sameRef = (a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean => !!a && !!b && refKey(a) === refKey(b);
export const isLocal = (ref: ModelRef): boolean => ref.kind === "local";

/** The ref a chat's saved pick (or the app default) names; null for one this page cannot name. */
export function refOf(pick: { readonly provider: string; readonly id: string } | null | undefined): ModelRef | null {
  if (!pick?.id) return null;
  if (pick.provider === "ollama" || pick.provider === "llama_cpp") return { kind: "local", provider: pick.provider, id: pick.id };
  if (pick.provider === "openrouter" || pick.provider === "zkapi") return { kind: "cloud", id: pick.id };
  if (pick.provider === "claude_cli" || isDirect(pick.provider)) {
    const id = isDirect(pick.provider) ? cloudOfDirect(pick.provider, pick.id) : cloudOfCli(pick.id);
    return id ? { kind: "cloud", id } : { kind: "app", id: pick.id, local: false };
  }
  // Only the app default comes as this: [model.local] on a running OpenAI-compatible server.
  if (pick.provider === "local") return { kind: "app", id: pick.id, local: true };
  return null;
}

/** A listed model's id on a direct route; null for another company's model, or one not listed (CLOUD_GROUPS). */
const directId = (route: DirectRoute, id: string): string | null => {
  const [vendor, model] = id.split(/\/(.*)/);
  return LISTED.includes(id) && vendor === DIRECT[route].vendor && model ? DIRECT[route].id(model) : null;
};
const cloudOfDirect = (route: DirectRoute, own: string): string | null => LISTED.find((id) => directId(route, id) === own) ?? null;

/** The ref runs on this computer: a local model, or an app-wide one served here. */
export const onThisComputer = (ref: ModelRef): boolean => ref.kind === "local" || (ref.kind === "app" && ref.local);

/**
 * The pick sent for a ref: hosted models go by the app-wide route (never another one); local ones think or not,
 * hosted ones take an effort. Null for the app-wide model, which a chat runs on without a pick.
 */
export function pickOf(ref: ModelRef, settings: ModelSettings): ModelPick | null {
  if (ref.kind === "app") return null;
  if (ref.kind === "local") {
    const think = settings.think[refKey(ref)];
    return { provider: ref.provider, id: ref.id, ...(think === undefined ? {} : { think }) };
  }
  return hostedPick(ref.id, settings.route, settings.effort[refKey(ref)] ?? DEFAULT_EFFORT);
}

/**
 * A hosted model's pick on `route`, even one the route cannot run (the chat box says so, model-menu.tsx): it then
 * fails there rather than going elsewhere unseen.
 */
function hostedPick(id: string, route: CloudRoute, effort: Effort | undefined): ModelPick {
  const own = route === "claude_cli" ? CLI_MODELS[id] : isDirect(route) ? directId(route, id) : id;
  return { provider: route, id: own ?? id, ...(effort && takesEffort(route) ? { effort } : {}) };
}

/** A chat's saved pick, sent with the route chosen now: a chat moved to hosted models follows a later switch of route. */
export function withRoute(pick: ModelPick, route: CloudRoute): ModelPick {
  const ref = refOf(pick);
  return ref?.kind === "cloud" ? hostedPick(ref.id, route, pick.effort) : pick;
}

// ---- what each route offers ----

/** Hosted models listed under one heading: a company's, or the ids the user added (OpenRouter only). */
export type RouteGroup = { readonly company: string; readonly ids: readonly string[]; readonly added: boolean };

/** The company a hosted id belongs to: its CLOUD_GROUPS one, else the vendor before "/"; null for neither. */
const companyOf = (id: string): string | null => CLOUD_GROUPS.find((g) => g.models.some((m) => m.id === id))?.company ?? (id.includes("/") ? id.split("/")[0]! : null);

const byCompany = (ids: readonly string[]): RouteGroup[] => {
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const company = companyOf(id) ?? "Other";
    groups.set(company, [...(groups.get(company) ?? []), id]);
  }
  return [...groups].map(([company, ids]) => ({ company, ids, added: false }));
};

/**
 * The hosted models `route` offers, by heading: OpenRouter the listed ones and the user's added ids, a company's own
 * API those of its models, the Claude CLI its CLI_MODELS, zkAPI what its client reports (none while it does not answer).
 */
export function routeModels(route: CloudRoute, catalog: Catalog | null, added: readonly string[]): readonly RouteGroup[] {
  if (route === "claude_cli") return byCompany(Object.keys(CLI_MODELS));
  if (route === "zkapi") return byCompany(catalog?.cloud.zkapiModels ?? []);
  if (isDirect(route)) return byCompany(LISTED.filter((id) => directId(route, id)));
  const listed = CLOUD_GROUPS.map((g) => ({ company: g.company, ids: g.models.map((m) => m.id), added: false }));
  return added.length ? [...listed, { company: "Added", ids: added, added: true }] : listed;
}

/**
 * Whether `route` runs the hosted model `id`. OpenRouter is asked about each id on its own (POST /models/check); a
 * zkAPI client that does not answer has not said what it serves, so picking waits for it (ModelPicker.choose).
 */
export function routeRuns(route: CloudRoute, id: string, catalog: Catalog | null): boolean {
  if (route === "claude_cli") return Object.hasOwn(CLI_MODELS, id);
  if (isDirect(route)) return directId(route, id) !== null;
  if (route === "zkapi") return catalog?.cloud.zkapi !== "ok" || catalog.cloud.zkapiModels.includes(id);
  return true;
}

// ---- names ----

const CLOUD_NAMES = new Map(CLOUD_GROUPS.flatMap((g) => g.models.map((m) => [m.id, m.name] as const)));

/** "qwen3:4b" stays as Ollama names it; a file shows its name without ".gguf"; a hosted model its own name. */
export function modelName(ref: ModelRef, names: Readonly<Record<string, string>> = {}): string {
  if (ref.kind === "app") return ref.id;
  if (ref.kind === "local") return ref.provider === "llama_cpp" ? (ref.id.split(/[\\/]/).at(-1) ?? ref.id).replace(/\.gguf$/i, "") : ref.id;
  return CLOUD_NAMES.get(ref.id) ?? names[ref.id]?.replace(/^[^:]+:\s*/, "") ?? ref.id;
}

// ---- saved lists ----

export const MODELS_KEY = "ethps.models.v1";

export type ModelSettings = {
  /** The picker's list, in order; null until the user changes it (the defaults follow what this machine has). */
  readonly pins: readonly ModelRef[] | null;
  /** OpenRouter ids the user added and OpenRouter confirmed. */
  readonly added: readonly string[];
  readonly effort: Readonly<Record<string, Effort>>;
  readonly think: Readonly<Record<string, boolean>>;
  readonly route: CloudRoute;
  /** The model picked last: a new chat starts on it. */
  readonly last: ModelRef | null;
  /** When each local model was last picked: the default pins put recent ones first. */
  readonly used: Readonly<Record<string, number>>;
  /** The app-wide model (refKey) when the page last saw it: a different one (.env or ethps.toml changed) clears `last`. */
  readonly appModel: string | null;
};

export const EMPTY_SETTINGS: ModelSettings = {
  pins: null,
  added: [],
  effort: {},
  think: {},
  route: "openrouter",
  last: null,
  used: {},
  appModel: null,
};

const isRef = (v: unknown): v is ModelRef => {
  const r = v as Record<string, unknown> | null;
  if (typeof r !== "object" || r === null || typeof r.id !== "string" || !r.id) return false;
  return r.kind === "cloud" || (r.kind === "app" && typeof r.local === "boolean") || (r.kind === "local" && (r.provider === "ollama" || r.provider === "llama_cpp"));
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const pickEntries = <T>(v: unknown, ok: (x: unknown) => x is T): Record<string, T> => (isRecord(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, T] => ok(e[1]))) : {});
const isEffort = (v: unknown): v is Effort => (EFFORTS as readonly unknown[]).includes(v);

/** The saved lists, each part checked; anything unreadable falls back to its default. */
export function parseSettings(text: string | null): ModelSettings {
  let raw: unknown;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    raw = null;
  }
  if (!isRecord(raw)) return EMPTY_SETTINGS;
  return {
    pins: Array.isArray(raw.pins) ? raw.pins.filter(isRef).slice(0, MAX_PINS) : null,
    added: Array.isArray(raw.added) ? raw.added.filter((i): i is string => typeof i === "string").slice(0, 50) : [],
    effort: pickEntries(raw.effort, isEffort),
    think: pickEntries(raw.think, (v): v is boolean => typeof v === "boolean"),
    route: typeof raw.route === "string" && Object.hasOwn(ROUTE_NAME, raw.route) ? (raw.route as CloudRoute) : "openrouter",
    last: isRef(raw.last) ? raw.last : null,
    used: pickEntries(raw.used, (v): v is number => typeof v === "number"),
    appModel: typeof raw.appModel === "string" ? raw.appModel : null,
  };
}

// ---- what this machine has (GET /models) ----

export type LocalCatalog = {
  readonly ollama: "running" | "installed" | "missing";
  readonly ollamaModels: readonly { readonly id: string; readonly size: number }[];
  readonly llamaServer: boolean;
  readonly gguf: readonly { readonly id: string; readonly name: string; readonly size: number }[];
};
export type Catalog = {
  readonly local: LocalCatalog;
  /**
   * keys: whether each key route's key is saved (absent from a chat server started before keys were per route);
   * zkapiModels: the ids the zkAPI client serves (empty unless zkapi is "ok").
   */
  readonly cloud: { readonly keys?: Readonly<Record<KeyRoute, boolean>>; readonly zkapi: string; readonly zkapiModels: readonly string[] };
  readonly default: { readonly provider: string; readonly id: string };
  readonly debug: boolean;
};

/** A local model the picker lists: whether it can run here (a .gguf file needs llama-server, which ETHPS does not install). */
export type LocalEntry = {
  readonly ref: ModelRef & { kind: "local" };
  readonly size: number;
  readonly usable: boolean;
};

export function localEntries(local: LocalCatalog): LocalEntry[] {
  const ollama = local.ollama !== "missing";
  return [
    ...local.ollamaModels.map((m) => ({
      ref: { kind: "local", provider: "ollama", id: m.id } as const,
      size: m.size,
      usable: ollama,
    })),
    ...local.gguf.map((g) => ({
      ref: { kind: "local", provider: "llama_cpp", id: g.id } as const,
      size: g.size,
      usable: local.llamaServer,
    })),
  ];
}

/** The picker's list: the user's own, or up to three local models (recent first, then smallest) and two hosted ones. */
export function pinsOf(settings: ModelSettings, local: readonly LocalEntry[]): readonly ModelRef[] {
  if (settings.pins) return settings.pins;
  const usable = local.filter((e) => e.usable);
  const recent = (e: LocalEntry) => settings.used[refKey(e.ref)] ?? 0;
  const chosen = [...usable].sort((a, b) => recent(b) - recent(a) || a.size - b.size).slice(0, DEFAULT_LOCAL_PINS);
  return [...chosen.map((e) => e.ref), ...DEFAULT_CLOUD_PINS].slice(0, MAX_PINS);
}

export function togglePin(pins: readonly ModelRef[], ref: ModelRef): readonly ModelRef[] | null {
  if (pins.some((p) => sameRef(p, ref))) return pins.filter((p) => !sameRef(p, ref));
  return pins.length >= MAX_PINS ? null : [...pins, ref];
}

export function movePin(pins: readonly ModelRef[], from: number, to: number): readonly ModelRef[] {
  if (from === to || from < 0 || to < 0 || from >= pins.length || to >= pins.length) return pins;
  const next = [...pins];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

// ---- switching ----

const company = (ref: ModelRef): string => (ref.kind === "cloud" ? companyOf(ref.id) : null) ?? "the AI company";

/**
 * What the user needs to know when a chat moves from `from` to `to`, said once under the chat box until the next
 * message. A hosted model reads the whole chat again from the start, with nothing cached. Leaving this computer,
 * it is also told who reads it, and that names and amounts stay hidden (the chat server masks every hosted call,
 * the earlier messages included). `viaCli`: it goes by the Claude CLI.
 */
export function switchNotice(from: ModelRef | null, to: ModelRef, viaCli = false): string | null {
  if (sameRef(from, to) || onThisComputer(to)) return null;
  const who = viaCli ? "Anthropic, through the Claude CLI" : company(to);
  const fromLocal = !from || onThisComputer(from);
  const fresh = "Your next message sends this whole chat again, so it starts fresh with nothing cached.";
  if (fromLocal) return `${fresh} It goes to ${who}, with names, addresses and amounts masked.`;
  return fresh;
}
