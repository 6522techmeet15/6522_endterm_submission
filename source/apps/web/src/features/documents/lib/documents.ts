/**
 * The document reader's client and verdicts. Reader responses are untrusted.
 *
 * The reader checks a document and sends its text straight to the chat server's general.db, for the
 * chat it was uploaded to; this page gets only the verdict. "Continue anyway", the cut-outs of where a
 * document's payment values show, and deleting a chat's documents go to the chat server (ChatDocumentsHttp).
 */
import { DOCUMENT_READER_URL, PAGE } from "../../../lib/config.js";
import type { IntentDocument } from "#packages/core/intent/index.js";

export type VerdictKind = "PASS" | "FLAG" | "REJECT";

export interface ReaderVerdict {
  documentId: string;
  verdict: VerdictKind;
  isolation: string;
  findings: ReaderFinding[];
  removed: RemovedCounts;
  reputation: "ok" | "bad" | "not_run" | null;
  /** How many payment rows code paired in it (reader/lines.py), 0 when fewer than two: a count, never a value. */
  paymentRows?: number;
  /** Which of those rows must not be paid as written, and why (reader/payment_values.py unsafe_rows). */
  unsafeRows?: UnsafeRow[];
}

export interface UnsafeRow {
  row: number;
  why: "checksum" | "reserved";
}

/** One thing the reader found. `reason` is one short line naming the page; `step` (which check found it) is
 *  for logs and tests, never shown, and missing on documents checked before it existed. */
export interface ReaderFinding {
  id: string;
  severity: string;
  page: number | null;
  reason: string;
  step?: string;
  /** The number of a cut-out of where it is on the page (GET /documents/<id>/crops/<n>), when the reader made one. */
  crop?: number;
}

/** One finding as the user reads it: "Blocked" or "Warning" and its one line (which already names the page).
 *  A document checked before findings had a step keeps its old line: severity, page, reason. */
export function findingLine(f: ReaderFinding): string {
  if (!f.step) return `${f.severity}${f.page == null ? "" : ` (page ${f.page + 1})`}: ${f.reason}`;
  return `${f.severity === "reject" ? "Blocked" : "Warning"}: ${f.reason}`;
}

const HIDDEN = "Text is in the file but a person can't see it (white on white, tiny, covered or off the page). Some invoice tools leave harmless hidden text; look at the picture to judge.";
const INSTRUCTIONS = "Real invoices don't talk to AI assistants. Text like this tries to steer the assistant, so the document can't be used. Type the payment details yourself.";
const INVISIBLE = "Characters you can't see were found. They can hide or change what the text says; they were removed or the document was stopped.";
const LINK = "Check where the link really goes before you open it. The assistant never opens it for you.";

/** One plain-words line per kind of finding: what it means and what to do. Fixed text, never the document's. */
const FINDING_HINTS: Record<string, string> = {
  hidden_text: HIDDEN,
  check_by_eye: "The file says one thing and the drawn page shows another, or the page was hard to read. Compare the value in the picture with what you expect before paying.",
  split_address: "An address is broken up by spaces. It was joined for checking; compare it with the picture.",
  injection: INSTRUCTIONS,
  disguised_injection: INSTRUCTIONS,
  unicode_tags: INVISIBLE,
  zero_width: INVISIBLE,
  variation_selectors: INVISIBLE,
  bidi_in_value: "Characters that flip text direction sit next to a payment value, so it may read differently than it is.",
  bidi_in_prose: "Characters that flip text direction were found. Usually harmless in right-to-left languages.",
  confusable: "Some words mix Latin letters with look-alike Greek or Cyrillic ones, a common trick to fake names and sites.",
  page_not_read: "This page could not be read, so it was not checked. Check its payment details yourself.",
  no_text: "No readable text was found, so nothing was checked. A scan that is too faint or small can cause this.",
  too_much_text: "Only the first part of the document was checked.",
  known_scam: "A link goes to a site on the scam list.",
  anchor_mismatch: "The link shows one site but goes to another. " + LINK,
  lookalike_host: LINK,
  lookalike_brand: LINK,
  shortener: LINK,
  ip_host: LINK,
  userinfo: LINK,
  link_address: "A link carries a payment address. Pay only the address you see on the page and expect.",
};

/** The plain-words line for a finding, or "" when there is none for its kind. */
export function findingHint(f: ReaderFinding): string {
  return FINDING_HINTS[f.id] ?? "";
}

/** What the reader removed before anything reaches the model: text that was there but nobody can see. */
export interface RemovedCounts {
  hiddenItems: number;
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function removedCounts(value: unknown): RemovedCounts {
  const r = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return { hiddenItems: count(r.hiddenItems) };
}

export interface PanelVerdict extends ReaderVerdict {
  label: string;
  kind: "file" | "link";
  confirmed?: boolean;
}

const MAX_LINKS = 5;

/** The reader's unsafe rows, each a row number within `rows` and a known reason; anything else is dropped. */
export function unsafeRows(list: unknown, rows: number): UnsafeRow[] {
  if (!Array.isArray(list)) return [];
  return list.filter((r): r is UnsafeRow => typeof r === "object" && r !== null && Number.isInteger(r.row) && r.row >= 1 && r.row <= rows && (r.why === "checksum" || r.why === "reserved"));
}

/** The reader's row count, when it is a whole number the page can offer to pay (2 to 100); else 0. */
export function paymentRows(n: unknown): number {
  return typeof n === "number" && Number.isInteger(n) && n >= 2 && n <= 100 ? n : 0;
}

/** http(s) URLs only, trailing punctuation stripped, at most five. */
export function detectLinks(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const url = match[0].replace(/[.,;:!?)]+$/, "");
    if (/^https?:\/\/./i.test(url) && !found.includes(url)) found.push(url);
    if (found.length >= MAX_LINKS) break;
  }
  return found;
}

/** PASS, or FLAG after "Continue anyway". The page reads these itself, so a model cannot skip a new one. */
export function readableAttachmentIds(attached: readonly PanelVerdict[]): string[] {
  return [...new Set(attached.filter((v) => v.verdict === "PASS" || (v.verdict === "FLAG" && v.confirmed)).map((v) => v.documentId))];
}


/** What the chat's verdict card shows, and the document's id (its text stays in general.db until the chat is deleted). */
export type StoredVerdict = Omit<PanelVerdict, "documentId"> & { documentId?: string };

export function storedVerdict(v: PanelVerdict): StoredVerdict {
  return {
    documentId: v.documentId,
    label: v.label,
    kind: v.kind,
    verdict: v.verdict,
    isolation: v.isolation,
    findings: v.findings.map((f) => ({ id: f.id, severity: f.severity, page: f.page, reason: f.reason, ...(f.step ? { step: f.step } : {}),
      ...(Number.isInteger(f.crop) && (f.crop as number) > 0 ? { crop: f.crop } : {}) })),
    removed: { ...v.removed },
    reputation: v.reputation,
    ...(v.confirmed ? { confirmed: true } : {}),
  };
}

/** ethps.toml document_reader.url (VITE_READER_URL), else http://127.0.0.1:<ports.document_reader>. */
export const READER_URL = DOCUMENT_READER_URL;

/** A secret, so it stays in .env (VITE_READER_TOKEN), never in ethps.toml. */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

export const READER_TOKEN = env.VITE_READER_TOKEN || "";

/** Minimal client for the local reader service. Never follows redirects; never echoes server text. */
export class ReaderHttp {
  readonly #base: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(baseUrl: string = READER_URL, token: string = READER_TOKEN, fetchImpl?: typeof fetch) {
    this.#base = baseUrl.replace(/\/+$/, "");
    this.#token = token;
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  get configured(): boolean {
    return this.#token.length > 0;
  }

  /** `chatId`: the chat the document belongs to; its text is deleted with that chat. A PNG or JPEG picture
   *  goes as its own type (the reader checks it against the file's first bytes); anything else as a PDF. */
  upload(file: File | Blob, chatId: string): Promise<ReaderVerdict> {
    const type = PICTURE_TYPES.includes(file.type) ? file.type : "application/pdf";
    return this.#send("/documents", file, type, chatId);
  }
  /** `allowDirect`: the user clicked "Send without hiding my address" for the message with this link (#260). */
  submitLink(url: string, chatId: string, allowDirect = false): Promise<ReaderVerdict> {
    return this.#send("/links", JSON.stringify(allowDirect ? { url, allowDirect } : { url }), "application/json", chatId);
  }

  async #send(path: string, body: BodyInit | undefined, contentType: string, chatId: string): Promise<ReaderVerdict> {
    let response: Response;
    let data: unknown;
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        method: "POST",
        headers: { "Content-Type": contentType, "X-Reader-Token": this.#token, "X-Chat-Id": chatId },
        ...(body === undefined ? {} : { body }),
        redirect: "error",
      });
      data = await response.json();
    } catch {
      throw new Error(READER_UNREACHABLE);
    }
    if (response.status === 404 && (data as { error?: { code?: unknown } } | null)?.error?.code === "DOCUMENT_NOT_FOUND") {
      throw new DocumentExpiredError();
    }
    const error = (data as { error?: { code?: unknown; reason?: unknown } } | null)?.error;
    if (response.status === 503 && error?.code === "PRIVATE_CONNECTION") {
      throw new PrivateLinkError(error.reason === "unreachable" ? "unreachable" : "down");
    }
    return parseVerdict(response, data);
  }
}

/** A verdict from the reader or the chat server; anything else is an error for the user. */
function parseVerdict(response: Response, data: unknown): ReaderVerdict {
  const d = data as Partial<ReaderVerdict> | null;
  if (!response.ok || !d || typeof d.documentId !== "string" || !["PASS", "FLAG", "REJECT"].includes(d.verdict as string)) {
    throw new Error(readerErrorMessage(response.status, data));
  }
  const rows = paymentRows(d.paymentRows);
  return {
    documentId: d.documentId,
    verdict: d.verdict as VerdictKind,
    isolation: String(d.isolation ?? ""),
    findings: Array.isArray(d.findings) ? d.findings : [],
    removed: removedCounts(d.removed),
    reputation: d.reputation ?? null,
    paymentRows: rows,
    unsafeRows: unsafeRows(d.unsafeRows, rows),
  };
}

const CHAT_SERVER_UNREACHABLE_FOR_DOCUMENTS =
  "Could not reach the chat server, which keeps checked documents. Check that it is running, then try again.";

/** The chat server's document routes for the trusted page. */
export class ChatDocumentsHttp {
  readonly #base: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(baseUrl: string, token: string, fetchImpl?: typeof fetch) {
    this.#base = baseUrl.replace(/\/+$/, "");
    this.#token = token;
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** A cut-out of where one of a document's payment values shows, as a blob: URL the caller revokes. */
  async crop(documentId: string, n: number): Promise<string> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}/documents/${encodeURIComponent(documentId)}/crops/${n}`, {
        headers: { "X-Chat-Token": this.#token },
        redirect: "error",
      });
    } catch {
      throw new Error(CHAT_SERVER_UNREACHABLE_FOR_DOCUMENTS);
    }
    if (!response.ok || response.headers.get("Content-Type") !== "image/png") throw new Error(readerErrorMessage(response.status, null));
    return URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "image/png" }));
  }

  /** "Continue anyway" on a FLAG: the confirmed verdict. */
  async confirm(id: string): Promise<ReaderVerdict> {
    const { response, data } = await this.#post(`/documents/${encodeURIComponent(id)}/continue`, {});
    if (response.status === 404) throw new DocumentExpiredError();
    return parseVerdict(response, data);
  }

  /** The visible text is kept in memory for intent and stays out of saved tool results. */
  async intentDocuments(chatId: string, documentIds: readonly string[], signal: AbortSignal): Promise<IntentDocument[]> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const { response, data } = await this.#post("/documents/intent", { chatId, documentIds }, deadline);
    const documents = (data as { documents?: unknown } | null)?.documents;
    if (!response.ok || !Array.isArray(documents)) return [];
    const out: IntentDocument[] = [];
    for (const id of documentIds) {
      const item = documents.find((d) => d?.documentId === id) as { pages?: unknown } | undefined;
      if (!Array.isArray(item?.pages)) continue;
      const pages = item.pages.filter((p) => Number.isInteger(p?.page) && p.page > 0 && typeof p.text === "string");
      if (pages.length === item.pages.length) out.push({ documentId: id, pages });
    }
    return out;
  }

  async #post(path: string, body: unknown, signal?: AbortSignal): Promise<{ response: Response; data: unknown }> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Chat-Token": this.#token },
        body: JSON.stringify(body),
        redirect: "error",
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new Error(CHAT_SERVER_UNREACHABLE_FOR_DOCUMENTS);
    }
    return { response, data: await response.json().catch(() => null) };
  }
}

const NOT_CONFIGURED =
  "The document reader is not set up for this page, so links and documents are not checked. Set VITE_READER_URL and VITE_READER_TOKEN, then reload.";

/** Pictures the reader reads by themselves (#171), besides PDFs. */
export const PICTURE_TYPES: readonly string[] = ["image/png", "image/jpeg"];

/** At most this many PDFs and pictures together go with one message. */
export const MAX_ATTACHMENTS = 1;

/** The icon of an attached file, from its type or, for a saved chip that keeps only the name, its extension. */
export function attachmentIcon(file: { name: string; type?: string }): "image" | "file" {
  return (file.type && PICTURE_TYPES.includes(file.type)) || /\.(png|jpe?g)$/i.test(file.name) ? "image" : "file";
}

export const READER_UNREACHABLE =
  "Could not reach the document reader. Check that it is running, then try again.";

/**
 * What a failed reader request means for the user. Only the reader's fixed error code is used,
 * never its text: the reply may echo parts of the document.
 */
const READER_CODE_MESSAGES: Readonly<Record<string, string>> = {
  FORBIDDEN: "The document reader refused this page. Check that VITE_READER_TOKEN matches the reader's token, then reload.",
  TOO_LARGE: "This file is too big (over 10 MB).",
  UNSUPPORTED_MEDIA_TYPE: "This file type is not supported.",
  BAD_REQUEST: "This file or link could not be read.",
  REQUEST_TIMEOUT: "The document reader took too long to check this. Try again, or try a smaller document.",
  DOCUMENT_NOT_FOUND: "That document is not available any more (documents expire after a while). Upload it again.",
  DOCUMENT_REJECTED: "The document failed the safety check and cannot be used. Type the values yourself, or use a different copy.",
  FLAG_NOT_CONFIRMED: "This document has a warning you have not accepted yet. Read it and press Continue anyway first.",
  STORE_UNAVAILABLE: "The document was checked but the chat server did not save it. Check that the chat server is running and that DOCUMENT_STORE_TOKEN is the same for both servers, then upload it again.",
  RATE_LIMITED: `The document reader checks at most ${PAGE["rate_limits.documents_per_min"]} documents and links a minute, and that many were just checked. Wait a minute, then try again.`,
};

export function readerErrorMessage(status: number, body: unknown): string {
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const known = typeof code === "string" ? READER_CODE_MESSAGES[code] : undefined;
  if (known) return known;
  if (status === 401 || status === 403) return READER_CODE_MESSAGES.FORBIDDEN as string;
  if (status === 413) return READER_CODE_MESSAGES.TOO_LARGE as string;
  if (status >= 200 && status < 300) return "The document reader sent a reply that could not be read. Try again.";
  return "The document reader could not check this. Try again; if it keeps happening, restart the document reader.";
}

/**
 * A link in the message could not be opened over the private connection (Tor), so the message is not sent (#260).
 * The chat offers Retry and "Send without hiding my address" for the whole message.
 */
export const PRIVATE_LINK_NOT_OPENED =
  "The private connection that hides your internet address is not working, so the link in your message was not opened and your message was not sent. Retry in a moment, or send it without hiding your address.";
/**
 * The private connection works, but the site could not be opened through it: many sites (behind Cloudflare or
 * Vercel) refuse Tor. The user pastes the page's text instead; no offer to open it from their own address.
 */
export const PRIVATE_LINK_UNREACHABLE =
  "We could not open the link in your message: the site refuses private connections, or is down. Your message was not sent. Copy the text from the page and paste it here instead.";
/** Either of the two: the message waits for Retry or "Send without hiding my address". */
export const isPrivateLinkFailure = (result: unknown): result is string => result === PRIVATE_LINK_NOT_OPENED || result === PRIVATE_LINK_UNREACHABLE;

/** The reader answered 503 PRIVATE_CONNECTION: nothing was opened. */
export class PrivateLinkError extends Error {
  constructor(readonly reason: "down" | "unreachable" = "down") {
    super(reason === "unreachable" ? PRIVATE_LINK_UNREACHABLE : PRIVATE_LINK_NOT_OPENED);
    this.name = "PrivateLinkError";
  }
}

/** A document the chat server no longer has (a chat saved before documents were kept, or deleted). */
export const DOCUMENT_EXPIRED = "This document is not available any more. Upload it again.";

/** The chat server answered 404 DOCUMENT_NOT_FOUND: the document is unknown. */
export class DocumentExpiredError extends Error {
  constructor() {
    super(DOCUMENT_EXPIRED);
    this.name = "DocumentExpiredError";
  }
}

/** Whether a tool result says the reader no longer has the document. */
export function documentExpiredIn(toolName: string, toolResult: unknown): boolean {
  if (toolName !== "read_document" || typeof toolResult !== "object" || toolResult === null) return false;
  const { ok, error } = toolResult as { ok?: unknown; error?: { code?: unknown } };
  return ok === false && error?.code === "DOCUMENT_NOT_FOUND";
}

/** Checked documents of this page load; the chat renders them. Their text is in general.db, not here. */
export class DocumentAttachments {
  latestUserRequest = "";
  #notConfiguredShown = false;
  readonly #client: ReaderHttp;
  readonly #chat: ChatDocumentsHttp | null;
  readonly #items: PanelVerdict[] = [];

  constructor(client: ReaderHttp, chat: ChatDocumentsHttp | null = null) {
    this.#client = client;
    this.#chat = chat;
  }

  async upload(file: File, chatId: string): Promise<PanelVerdict> {
    this.#requireConfigured();
    return this.#add(await this.#client.upload(file, chatId), file.name, "file");
  }

  async submitLink(url: string, chatId: string, allowDirect = false): Promise<PanelVerdict> {
    this.#requireConfigured();
    return this.#add(await this.#client.submitLink(url, chatId, allowDirect), url, "link");
  }

  /** A document of a reopened chat, so "Continue anyway" and reading it work again. */
  remember(v: PanelVerdict): void {
    if (!this.#items.some((i) => i.documentId === v.documentId)) this.#items.push(v);
  }

  async intentDocuments(chatId: string, ids: readonly string[], signal: AbortSignal): Promise<IntentDocument[]> {
    if (!this.#chat || !ids.length) return [];
    try {
      return await this.#chat.intentDocuments(chatId, ids, signal);
    } catch {
      return [];
    }
  }

  /**
   * Checks the links in a message. With no reader configured nothing is sent. A link the private connection
   * could not open is PRIVATE_LINK_NOT_OPENED; `allowDirect` lets them be opened directly (#260).
   */
  async submitTypedLinks(text: string, chatId: string, allowDirect = false): Promise<(PanelVerdict | string)[]> {
    const urls = detectLinks(text);
    if (!urls.length) return [];
    if (!this.#client.configured) {
      if (this.#notConfiguredShown) return [];
      this.#notConfiguredShown = true;
      return [NOT_CONFIGURED];
    }
    const results: (PanelVerdict | string)[] = [];
    for (const url of urls) {
      try {
        results.push(await this.submitLink(url, chatId, allowDirect));
      } catch (error) {
        results.push(error instanceof Error && error.message ? error.message : "The link could not be checked. Try again.");
      }
    }
    return results;
  }

  #requireConfigured(): void {
    if (!this.#client.configured) throw new Error(NOT_CONFIGURED);
  }

  /** A cut-out of a document's payment value (a blob: URL to revoke), or null when there is none. */
  async crop(documentId: string, n: number): Promise<string | null> {
    try {
      return this.#chat ? await this.#chat.crop(documentId, n) : null;
    } catch {
      return null;
    }
  }

  /** "Continue anyway" for a FLAG document: the new verdict, "expired", or null if it failed. */
  async confirm(id: string): Promise<PanelVerdict | "expired" | null> {
    const item = this.#items.find((i) => i.documentId === id);
    if (!item || !this.#chat) return null;
    try {
      Object.assign(item, await this.#chat.confirm(id), { confirmed: true });
      return item;
    } catch (error) {
      return error instanceof DocumentExpiredError ? "expired" : null;
    }
  }

  #add(v: ReaderVerdict, label: string, kind: "file" | "link"): PanelVerdict {
    const item = { ...v, label, kind };
    this.#items.push(item);
    return item;
  }
}
