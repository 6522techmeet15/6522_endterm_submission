import { redactSecrets } from "#packages/core/privacy/index.js";
import { chatStatusMessage, CHAT_SERVER_UNREACHABLE } from "../../chat/lib/chat-loop.js";
import type { KeyValueStorage } from "../../../lib/utils.js";
import type { ModelPick } from "../../model-picker/lib/models.js";
import { parseUserText, type Entry } from "./entries.js";

/**
 * Saved chats live in the chat server's general.db (`/chats`, the same token as /chat). This browser
 * keeps only the open chat's id.
 */

export interface ChatSummary {
  readonly id: string;
  readonly title: string;
  /** True once the user named the chat: its title is then no longer taken from the first message. */
  readonly renamed: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The chat's own model from the picker (features/model-picker), as the chat server checks it; null: the app-wide model. */
  readonly model?: ModelPick | null;
}

export interface SavedChat extends ChatSummary {
  readonly entries: Entry[];
}

/** The only key the page keeps in this browser's localStorage. */
export const CURRENT_KEY = "ethps.current-session.v1";
export const NEW_CHAT = "New chat";

export function newChatId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The chat's name from its first message (secrets already removed), or "New chat". */
export function chatTitle(entries: readonly Entry[]): string {
  const first = entries.find((e) => e.kind === "user");
  const words = first ? parseUserText(first.redacted).map((p) => ("text" in p ? p.text : p.kind === "message" ? p.parts.map((t) => t.text).join("") : p.kind === "document" ? p.name : p.url)) : [];
  const text = words.join(" ").replace(/\s+/g, " ").trim();
  if (!text) return NEW_CHAT;
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

/** A 32-byte hex value is a private key or a transaction hash: never kept in a title. */
const SECRET_HEX = /(?:0x)?[0-9a-fA-F]{64}/g;

/** A title the user typed, made safe to show and keep; null when nothing is left to keep. */
export function cleanTitle(text: string): string | null {
  const title = redactSecrets(text.replace(/\s+/g, " ").trim()).replace(SECRET_HEX, "[redacted]").slice(0, 60);
  return title || null;
}

function isSummary(value: unknown): value is ChatSummary {
  const c = value as Record<string, unknown> | null;
  return typeof c === "object" && c !== null && typeof c.id === "string" && typeof c.title === "string" && typeof c.renamed === "boolean" && typeof c.createdAt === "number" && typeof c.updatedAt === "number";
}

function isEntry(value: unknown): value is Entry {
  const e = value as Record<string, unknown> | null;
  return typeof e === "object" && e !== null && typeof e.id === "string" && typeof e.turnId === "string" && typeof e.at === "number" && (e.kind === "user" || e.kind === "assistant" || e.kind === "ethps" || e.kind === "card");
}

export class ChatStore {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #storage: KeyValueStorage | null;
  #list: ChatSummary[] = [];

  /** `url`: the chat server's /chats. */
  constructor(url: string, token: string, fetchImpl: typeof fetch, storage: KeyValueStorage | null) {
    this.#url = url;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#storage = storage;
  }

  /** The saved chats, most recently changed first, as last read or written. */
  list(): readonly ChatSummary[] {
    return this.#list;
  }

  async refresh(): Promise<void> {
    const body = (await this.#call("GET", "")) as { chats?: unknown };
    this.#list = Array.isArray(body.chats) ? body.chats.filter(isSummary) : [];
  }

  async get(id: string): Promise<SavedChat> {
    const body = await this.#call("GET", `/${encodeURIComponent(id)}`);
    if (!isSummary(body)) throw new Error(chatStatusMessage(200));
    const raw = body as unknown as { entries?: unknown };
    return { ...body, entries: Array.isArray(raw.entries) ? raw.entries.filter(isEntry) : [] };
  }

  async create(id: string, title: string): Promise<void> {
    await this.#call("POST", "", { id, title });
    const now = Date.now();
    this.#touch({ id, title, renamed: false, createdAt: now, updatedAt: now });
  }

  async update(id: string, change: { title?: string; renamed?: boolean; model?: ModelPick | null }): Promise<void> {
    await this.#call("PATCH", `/${encodeURIComponent(id)}`, change);
    const saved = this.#list.find((c) => c.id === id);
    if (saved) this.#touch({ ...saved, ...(change.title === undefined ? {} : { title: change.title }), ...(change.renamed === undefined ? {} : { renamed: change.renamed }) });
  }

  /** Deletes the chat with its documents. */
  async remove(id: string): Promise<void> {
    await this.#call("DELETE", `/${encodeURIComponent(id)}`);
    this.#list = this.#list.filter((c) => c.id !== id);
    if (this.current() === id) this.setCurrent(null);
  }

  /** Adds the entry at the end of the chat, or replaces the saved entry with its id. */
  async putEntry(chatId: string, entry: Entry): Promise<void> {
    await this.#call("PUT", `/${encodeURIComponent(chatId)}/entries/${encodeURIComponent(entry.id)}`, entry);
    const saved = this.#list.find((c) => c.id === chatId);
    if (saved) this.#touch(saved);
  }

  current(): string | null {
    try {
      return this.#storage?.getItem(CURRENT_KEY) ?? null;
    } catch {
      return null;
    }
  }

  setCurrent(id: string | null): void {
    try {
      if (id === null) this.#storage?.removeItem(CURRENT_KEY);
      else this.#storage?.setItem(CURRENT_KEY, id);
    } catch {
      // storage blocked: the open chat is just not reopened after a reload
    }
  }

  #touch(chat: ChatSummary): void {
    this.#list = [{ ...chat, updatedAt: Date.now() }, ...this.#list.filter((c) => c.id !== chat.id)];
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}${path}`, {
        method,
        headers: { ...(this.#token ? { "X-Chat-Token": this.#token } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
      });
    } catch {
      throw new Error(CHAT_SERVER_UNREACHABLE);
    }
    const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (!response.ok) throw new Error(typeof data?.error === "string" && data.error ? data.error : chatStatusMessage(response.status));
    return data ?? {};
  }
}
