import { describe, expect, it } from "vitest";
import { DEFAULT_READ_TIMEOUT_MS, HttpDocumentClient } from "../../../packages/core/tools/document-client.js";

const DOC_ID = "0123456789abcdef0123456789abcdef";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function codeOf(fetchImpl: typeof fetch): Promise<{ code: string; message: string }> {
  const client = new HttpDocumentClient("http://127.0.0.1:8000", "tok", fetchImpl);
  try {
    await client.read(DOC_ID, "pay it");
  } catch (e) {
    const err = e as { code: string; message: string };
    return { code: err.code, message: err.message };
  }
  throw new Error("expected rejection");
}

describe("HttpDocumentClient (read_document)", () => {
  it("posts the request to the chat server with the chat token and returns the result", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return json(200, { trust: "untrusted_document", facts: [] });
    }) as unknown as typeof fetch;
    const r = await new HttpDocumentClient("http://127.0.0.1:8000/", "tok", fetchImpl).read(DOC_ID, "pay it");
    expect(r).toMatchObject({ trust: "untrusted_document" });
    expect(seen?.url).toBe(`http://127.0.0.1:8000/documents/${DOC_ID}/read`);
    expect(seen?.init.method).toBe("POST");
    expect((seen?.init.headers as Record<string, string>)["X-Chat-Token"]).toBe("tok");
    expect(JSON.parse(seen?.init.body as string)).toEqual({ userRequest: "pay it" });
  });

  it("maps HTTP and network errors to access-layer codes without echoing the body", async () => {
    const secret = "SECRET-SERVER-TEXT";
    const err = (code: string) => ({ error: { code, message: secret } });
    const cases: Array<[() => Promise<Response>, string]> = [
      [async () => json(404, err("DOCUMENT_NOT_FOUND")), "DOCUMENT_NOT_FOUND"],
      [async () => json(409, err("DOCUMENT_REJECTED")), "DOCUMENT_REJECTED"],
      [async () => json(409, err("FLAG_NOT_CONFIRMED")), "FLAG_NOT_CONFIRMED"],
      [async () => json(409, err("OTHER")), "DOCUMENT_READER_UNAVAILABLE"],
      [async () => json(502, err("INTERNAL")), "DOCUMENT_READER_UNAVAILABLE"],
      [async () => json(403, err("FORBIDDEN")), "DOCUMENT_READER_UNAVAILABLE"],
      [async () => new Response("not json", { status: 409 }), "DOCUMENT_READER_UNAVAILABLE"],
      [async () => { throw new TypeError("fetch failed"); }, "DOCUMENT_READER_UNAVAILABLE"],
    ];
    for (const [fn, code] of cases) {
      const r = await codeOf(fn as unknown as typeof fetch);
      expect(r.code).toBe(code);
      expect(r.message).not.toContain(secret);
    }
  });

  it("rejects a success body that is not marked untrusted_document", async () => {
    for (const body of [{ facts: [] }, { trust: "trusted" }, [1], "x", null]) {
      const r = await codeOf((async () => json(200, body)) as unknown as typeof fetch);
      expect(r.code).toBe("DOCUMENT_READER_UNAVAILABLE");
    }
  });

  it("times out via abort signal", async () => {
    const fetchImpl = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => {
        init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
      })) as unknown as typeof fetch;
    const client = new HttpDocumentClient("http://127.0.0.1:8000", "tok", fetchImpl, 20);
    await expect(client.read(DOC_ID, "x")).rejects.toMatchObject({ code: "DOCUMENT_READER_UNAVAILABLE" });
  });

  it("gives up after 15 s by default: reading a stored document is a local lookup", () => {
    expect(DEFAULT_READ_TIMEOUT_MS).toBe(15_000);
  });

  it("refuses redirects", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      seen = init;
      return json(200, { trust: "untrusted_document" });
    }) as unknown as typeof fetch;
    await new HttpDocumentClient("http://127.0.0.1:8000", "tok", fetchImpl).read(DOC_ID, "x");
    expect(seen?.redirect).toBe("error");
  });
});

describe("HttpDocumentClient default fetch", () => {
  it("calls the global fetch with globalThis as `this`, as browsers require", async () => {
    const original = globalThis.fetch;
    // Browser fetch throws "Illegal invocation" unless called on the window (globalThis).
    globalThis.fetch = function (this: unknown) {
      if (this !== undefined && this !== globalThis) return Promise.reject(new TypeError("Illegal invocation"));
      return Promise.resolve(json(200, { trust: "untrusted_document", fields: [] }));
    } as unknown as typeof fetch;
    try {
      const facts = await new HttpDocumentClient("http://127.0.0.1:8000", "tok").read(DOC_ID, "pay this invoice");
      expect(facts).toMatchObject({ trust: "untrusted_document" });
    } finally {
      globalThis.fetch = original;
    }
  });
});
