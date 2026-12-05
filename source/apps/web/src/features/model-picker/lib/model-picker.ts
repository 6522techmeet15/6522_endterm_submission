import { createChanges, type KeyValueStorage } from "@/lib/utils";
import {
  CLOUD_GROUPS,
  EMPTY_SETTINGS,
  isDirect,
  isKeyRoute,
  localEntries,
  MODELS_KEY,
  movePin,
  parseSettings,
  pickOf,
  pinsOf,
  refKey,
  onThisComputer,
  refOf,
  togglePin,
  type Catalog,
  type CloudRoute,
  type Effort,
  type LocalEntry,
  type ModelPick,
  type ModelRef,
  type ModelSettings,
} from "./models";

/** What the chat server says about OpenRouter ids (POST /models/check): its name, whether it reasons; null: no such model. */
type RouterInfo = { readonly name: string; readonly reasoning: boolean } | null;

const UNREACHABLE = "Could not reach the chat server. Check that it is running, then try again.";

/**
 * The model picker's state for the whole page: what this machine has (GET /models), the app-wide lists, which model is
 * loading, and the More models card. Each chat's own model lives with the chat (ChatModel.model): `choose` hands it
 * the new pick only once the model can answer, so a switch that fails leaves the chat on its model.
 */
export class ModelPicker {
  readonly changes = createChanges();
  catalog: Catalog | null = null;
  settings: ModelSettings;
  /** OpenRouter's answer per hosted id shown in the card (the offered ones and the added ones). */
  router: Readonly<Record<string, RouterInfo>> = {};
  /** The local model being started for the open chat: sending waits for it. */
  loading: ModelRef | null = null;
  /** The app-wide model (ethps.toml [model]) as a ref, once the chat server has said which it is. */
  get defaultRef(): ModelRef | null {
    return refOf(this.catalog?.default);
  }

  /** Said when the app-wide model changed since the page last saw it (#followAppModel): a new chat follows it. */
  readonly appModelChanges = createChanges();

  /** Why the last switch did not happen; cleared by the next one. */
  error: string | null = null;
  /** The More models card; `focus` "key" puts the cursor in the route's key field. */
  card: { readonly open: boolean; readonly focus: "key" | null } = { open: false, focus: null };
  /** A hosted model picked before its route was ready: it is used once the key is saved. */
  #pending: { ref: ModelRef; apply: (pick: ModelPick | null) => void } | null = null;
  readonly #origin: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #storage: KeyValueStorage;

  /** `origin`: the chat server's address; `storage`: the page's saved values (the chat server's /state). */
  constructor(origin: string, token: string, fetchImpl: typeof fetch, storage: KeyValueStorage) {
    this.#origin = origin;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#storage = storage;
    let saved: string | null = null;
    try {
      saved = storage.getItem(MODELS_KEY);
    } catch {
      saved = null;
    }
    this.settings = saved ? parseSettings(saved) : EMPTY_SETTINGS;
  }

  get local(): readonly LocalEntry[] {
    return this.catalog ? localEntries(this.catalog.local) : [];
  }

  get pins(): readonly ModelRef[] {
    return pinsOf(this.settings, this.local);
  }

  get debug(): boolean {
    return this.catalog?.debug ?? false;
  }

  /** Asks the chat server what this machine has and which hosted routes are ready. */
  async refresh(): Promise<void> {
    try {
      this.catalog = (await this.#call("GET", "/models")) as Catalog;
      this.#followAppModel();
      this.#addDefault();
      this.#routeFromSettings();
      if (this.#appModel === "wanted") {
        this.#appModel = "no";
        void this.loadAppModel();
      }
    } catch {
      // The picker shows what it knew; the chat itself says when the chat server is down.
    }
    this.changes.notify();
  }

  /**
   * An app-wide model on the Claude CLI or a company's own API (ethps.toml or .env) puts the route there once per page
   * load, so its model is picked as the app runs it; a switch away lasts until the next load.
   */
  #routeFromSettings(): void {
    if (this.#routeChecked || !this.catalog) return;
    this.#routeChecked = true;
    const { provider } = this.catalog.default;
    if ((provider === "claude_cli" || isDirect(provider)) && this.settings.route !== provider) this.#save({ route: provider });
  }
  #routeChecked = false;

  /**
   * After the app-wide model changed (.env or ethps.toml, then a restart), new chats start on it again rather than on
   * the model picked last. The first time the page sees one, it only notes it.
   */
  #followAppModel(): void {
    const ref = this.defaultRef;
    if (!ref || this.settings.appModel === refKey(ref)) return;
    const moved = this.settings.appModel !== null;
    this.#save({ appModel: refKey(ref), ...(moved ? { last: null } : {}) });
    if (moved) this.appModelChanges.notify();
  }

  /** The OpenRouter id set in ethps.toml or .env is one of the added models, as if typed in Add a model, while it is set. */
  #addDefault(): void {
    const id = this.configuredCloud;
    if (!id || this.settings.added.includes(id) || CLOUD_GROUPS.some((g) => g.models.some((m) => m.id === id))) return;
    this.#save({ added: [...this.settings.added, id] });
  }

  /** The OpenRouter id the app-wide model is set to (ethps.toml, or LLM_MODEL in .env); it cannot be removed here. */
  get configuredCloud(): string | null {
    const fallback = this.defaultRef;
    return fallback?.kind === "cloud" ? fallback.id : null;
  }

  /** Asks OpenRouter (through the chat server) about every hosted id the card shows, and `also`, once per page load. */
  async checkCloud(also: readonly string[] = []): Promise<void> {
    const ids = [...new Set([...CLOUD_GROUPS.flatMap((g) => g.models.map((m) => m.id)), ...this.settings.added, ...also])].filter((id) => !(id in this.router));
    if (!ids.length) return;
    try {
      const body = (await this.#call("POST", "/models/check", { ids })) as {
        models: Record<string, RouterInfo>;
      };
      this.router = { ...this.router, ...body.models };
      this.changes.notify();
    } catch {
      // OpenRouter could not be reached: the models are still listed, unchecked.
    }
  }

  /**
   * Moves the open chat to `ref`: `apply` gets the pick once the model can answer. A hosted model goes by the route
   * chosen now: the card and the menu offer only the models it runs (routeModels, routeRuns). One whose route is not
   * ready opens the card at its key (or the zkAPI client's state) and waits; a local model is started first, and the
   * chat box waits while it loads. Anything that fails leaves the chat on its model, with the reason in `error`.
   * The app-wide model's own ref applies null: the chat goes back to the app-wide model.
   */
  async choose(ref: ModelRef, apply: (pick: ModelPick | null) => void): Promise<void> {
    if (this.loading) return;
    this.error = null;
    this.#pending = null;
    if (ref.kind === "cloud" && !this.#routeReady()) {
      if (!this.catalog) await this.refresh(); // what it says now; the card asks again as it opens
      if (!this.#routeReady()) {
        this.#pending = { ref, apply };
        if (this.settings.route === "zkapi") this.error = "The zkAPI client on this computer is not answering. Start it, or switch to OpenRouter.";
        this.openCard(isKeyRoute(this.settings.route) ? "key" : null);
        return;
      }
    }
    const pick = pickOf(ref, this.settings);
    if (onThisComputer(ref) && !(await this.#load(ref, pick))) return;
    apply(pick);
    this.#save({
      last: ref,
      ...(ref.kind === "local" ? { used: { ...this.settings.used, [refKey(ref)]: Date.now() } } : {}),
    });
  }

  /**
   * Starts and loads a model on this computer (`pick` null: the app-wide one); the chat box waits meanwhile (`loading`).
   * False when it cannot run, with the reason in `error`.
   */
  async #load(ref: ModelRef, pick: ModelPick | null): Promise<boolean> {
    this.loading = ref;
    this.changes.notify();
    try {
      await this.#call("POST", "/models/load", { model: pick });
      return true;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      this.loading = null;
      this.changes.notify();
    }
  }

  /**
   * A chat on the app-wide model (ethps.toml or .env) gets it ready as if it had been picked: a model on this computer
   * is loaded first, once per page load, while the chat box waits. Asked before the chat server has said which model
   * that is, it waits for the answer.
   */
  async loadAppModel(): Promise<void> {
    if (this.#appModel !== "no") return;
    if (!this.catalog) {
      this.#appModel = "wanted";
      return;
    }
    const ref = this.defaultRef;
    this.#appModel = "done";
    if (!ref || !onThisComputer(ref) || this.loading) return;
    this.error = null;
    await this.#load(ref, null);
  }
  #appModel: "no" | "wanted" | "done" = "no";

  /** Checks the route's key with its company and saves it on the chat server; a model picked before it is then used. Returns the error, or null. */
  async saveKey(key: string): Promise<string | null> {
    try {
      await this.#call("POST", "/models/key", { route: this.settings.route, key });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    await this.refresh();
    const pending = this.#pending;
    if (pending) {
      this.closeCard();
      await this.choose(pending.ref, pending.apply);
    }
    return null;
  }

  /** Adds an OpenRouter id the user typed, once OpenRouter confirms it exists. Returns the error, or null. */
  async addModel(raw: string): Promise<string | null> {
    const id = raw.trim().replace(/^https?:\/\/openrouter\.ai\//, "");
    if (!/^~?[A-Za-z0-9._-]+\/[A-Za-z0-9._:@+-]+$/.test(id)) return "Type the id as OpenRouter shows it, like openai/gpt-6-luna.";
    if (this.settings.added.includes(id) || CLOUD_GROUPS.some((g) => g.models.some((m) => m.id === id))) return "That model is already in the list.";
    let found: RouterInfo;
    try {
      const body = (await this.#call("POST", "/models/check", { ids: [id] })) as {
        models: Record<string, RouterInfo>;
      };
      found = body.models[id] ?? null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (!found) return `OpenRouter has no model called ${id}.`;
    this.router = { ...this.router, [id]: found };
    this.#save({ added: [...this.settings.added, id] });
    return null;
  }

  removeAdded(id: string): void {
    const pins = this.settings.pins?.filter((p) => !(p.kind === "cloud" && p.id === id));
    this.#save({ added: this.settings.added.filter((a) => a !== id), ...(pins ? { pins } : {}) });
  }

  /** False when the list is full (MAX_PINS). */
  togglePin(ref: ModelRef): boolean {
    const next = togglePin(this.pins, ref);
    if (!next) return false;
    this.#save({ pins: next });
    return true;
  }

  movePin(from: number, to: number): void {
    this.#save({ pins: movePin(this.pins, from, to) });
  }

  /** A hosted model's effort for the chats that pick it from now on. */
  setEffort(ref: ModelRef, effort: Effort): void {
    this.#save({ effort: { ...this.settings.effort, [refKey(ref)]: effort } });
  }

  setThink(ref: ModelRef, on: boolean): void {
    this.#save({ think: { ...this.settings.think, [refKey(ref)]: on } });
  }

  setRoute(route: CloudRoute): void {
    this.#save({ route });
  }

  openCard(focus: "key" | null = null): void {
    this.card = { open: true, focus };
    this.changes.notify();
    void this.refresh();
    void this.checkCloud();
  }

  closeCard(): void {
    this.card = { open: false, focus: null };
    this.changes.notify();
  }

  #routeReady(): boolean {
    const cloud = this.catalog?.cloud;
    const { route } = this.settings;
    if (route === "zkapi") return cloud?.zkapi === "ok";
    return isKeyRoute(route) ? !!cloud?.keys?.[route] : true;
  }

  #save(change: Partial<ModelSettings>): void {
    this.settings = { ...this.settings, ...change };
    try {
      this.#storage.setItem(MODELS_KEY, JSON.stringify(this.settings));
    } catch {
      // Not saved: the lists last until a reload.
    }
    this.changes.notify();
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, this.#origin).toString(), {
        method,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(this.#token ? { "X-Chat-Token": this.#token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error(UNREACHABLE);
    }
    const got = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (!response.ok || got === null) throw new Error(typeof got?.error === "string" && got.error ? got.error : UNREACHABLE);
    return got;
  }
}
