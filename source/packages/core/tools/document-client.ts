import { AccessLayerError, type AccessLayerErrorCode } from "../../shared/errors/errors.js";

/**
 * Source of read_document results. The page gets a document's payment values (found by code when the
 * reader checked it), never its text: the chat server adds the text, in a <pdf> tag, only to the
 * model's copy of the result. Everything here is untrusted document data.
 */
export interface DocumentSource {
  read(documentId: string, userRequest: string): Promise<unknown>;
}

/** Reading a stored document is a database lookup on this computer: quick, so a short limit. */
export const DEFAULT_READ_TIMEOUT_MS = 15_000;

const MESSAGES: Record<string, string> = {
  DOCUMENT_READER_UNAVAILABLE: "The chat server did not answer, so the document cannot be read. Try again in a moment, or type the values yourself.",
  DOCUMENT_NOT_FOUND: "That document is not available any more (its chat was deleted). Upload it again.",
  DOCUMENT_REJECTED: "The document failed the safety check and cannot be used. Type the values yourself, or use a different copy of the document.",
  FLAG_NOT_CONFIRMED: "The document has a warning the user has not accepted yet. The user must read it and press Continue anyway on the document before it can be used.",
};

function fail(code: keyof typeof MESSAGES): AccessLayerError {
  return new AccessLayerError(code as AccessLayerErrorCode, MESSAGES[code] as string);
}

/** HTTP client for the chat server's stored documents (general.db). Never echoes server text. */
export class HttpDocumentClient implements DocumentSource {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, token: string, fetchImpl?: typeof fetch, timeoutMs: number = DEFAULT_READ_TIMEOUT_MS) {
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
    this.#token = token;
    // Browsers throw "Illegal invocation" when fetch is called with `this` other than window.
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = timeoutMs;
  }

  async read(documentId: string, userRequest: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    let body: unknown;
    try {
      response = await this.#fetch(`${this.#baseUrl}/documents/${encodeURIComponent(documentId)}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Chat-Token": this.#token },
        body: JSON.stringify({ userRequest }),
        redirect: "error",
        signal: controller.signal,
      });
      body = await response.json().catch(() => undefined);
    } catch {
      throw fail("DOCUMENT_READER_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 404) throw fail("DOCUMENT_NOT_FOUND");
    if (response.status === 409) {
      const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
      if (code === "DOCUMENT_REJECTED" || code === "FLAG_NOT_CONFIRMED") throw fail(code);
      throw fail("DOCUMENT_READER_UNAVAILABLE");
    }
    if (!response.ok) throw fail("DOCUMENT_READER_UNAVAILABLE");
    if (typeof body !== "object" || body === null || Array.isArray(body) || (body as { trust?: unknown }).trust !== "untrusted_document") {
      throw fail("DOCUMENT_READER_UNAVAILABLE");
    }
    return body;
  }
}
