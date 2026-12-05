import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ChatDocumentsHttp, detectLinks, DOCUMENT_EXPIRED, DocumentAttachments, DocumentExpiredError, documentExpiredIn, isPrivateLinkFailure, PRIVATE_LINK_NOT_OPENED, PRIVATE_LINK_UNREACHABLE, PrivateLinkError, readableAttachmentIds, ReaderHttp, readerErrorMessage, storedVerdict, type PanelVerdict } from "@/features/documents/lib/documents";
import { cleanVerdict as base } from "../../../fixtures";

describe("storedVerdict", () => {
  it("keeps what the chat shows and the document id, so a reopened chat can read the document again", () => {
    const stored = storedVerdict({ ...base, verdict: "FLAG", findings: [{ id: "f", severity: "flag", page: null, reason: "r" }] });
    expect(stored.documentId).toBe(base.documentId);
    expect(stored).not.toHaveProperty("expiresAt");
    expect(stored.findings).toEqual([{ id: "f", severity: "flag", page: null, reason: "r" }]);
  });
});

describe("detectLinks", () => {
  it("finds https and http URLs but not javascript: or data:", () => {
    const text = "see https://a.com/x and http://b.org/y, plus javascript:alert(1) data:text/html,hi";
    expect(detectLinks(text)).toEqual(["https://a.com/x", "http://b.org/y"]);
  });
  it("strips trailing punctuation and caps at 5", () => {
    expect(detectLinks("(https://a.com/p).")).toEqual(["https://a.com/p"]);
    const many = Array.from({ length: 8 }, (_, i) => `https://h${i}.com`).join(" ");
    expect(detectLinks(many)).toHaveLength(5);
  });
});

describe("ReaderHttp", () => {
  it("sends a PNG or JPEG picture as its own type, and anything else as a PDF (#171)", async () => {
    const types: string[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      types.push((init.headers as Record<string, string>)["Content-Type"]!);
      return new Response(JSON.stringify({ documentId: "b".repeat(32), verdict: "PASS", isolation: "wasm", findings: [], removed: { hiddenItems: 0 }, reputation: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const http = new ReaderHttp("http://r", "t", fake);
    for (const type of ["image/png", "image/jpeg", "image/gif", "application/pdf", ""]) await http.upload(new File(["x"], "f", { type }), "chat-1");
    expect(types).toEqual(["image/png", "image/jpeg", "application/pdf", "application/pdf", "application/pdf"]);
  });

  it("sends token, chat id, raw pdf and redirect:error", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ documentId: "b".repeat(32), verdict: "PASS", isolation: "x", findings: [], removed: { hiddenItems: 2 }, reputation: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const http = new ReaderHttp("http://r:1/", "tok", fake);
    expect((await http.upload(new Blob(["%PDF"]), "chat-1")).removed).toEqual({ hiddenItems: 2 });
    await http.submitLink("https://a.com", "chat-1");
    expect(calls.map((c) => c.url)).toEqual(["http://r:1/documents", "http://r:1/links"]);
    for (const c of calls) {
      expect(c.init.redirect).toBe("error");
      expect((c.init.headers as Record<string, string>)["X-Reader-Token"]).toBe("tok");
      expect((c.init.headers as Record<string, string>)["X-Chat-Id"]).toBe("chat-1");
    }
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/pdf");
  });
  it("throws a generic error on failure, never the reader's own text", async () => {
    const fake = (async () => new Response(JSON.stringify({ error: { code: "X", message: "secret" } }), { status: 500 })) as unknown as typeof fetch;
    const failure = new ReaderHttp("http://r", "t", fake).submitLink("https://a.com", "chat-1");
    await expect(failure).rejects.toThrow(/restart the document reader/);
    await expect(failure).rejects.not.toThrow(/secret/);
  });
  it("explains a known reader error code and what to do", async () => {
    const fake = (async () => new Response(JSON.stringify({ error: { code: "TOO_LARGE", message: "secret" } }), { status: 413 })) as unknown as typeof fetch;
    await expect(new ReaderHttp("http://r", "t", fake).upload(new Blob(["x"]), "chat-1")).rejects.toThrow("This file is too big (over 10 MB).");
  });
  it("says the reader is unreachable when the request cannot be made", async () => {
    const fake = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    await expect(new ReaderHttp("http://r", "t", fake).submitLink("https://a.com", "chat-1")).rejects.toThrow(/Could not reach the document reader/);
  });
});

describe("DocumentAttachments typed links (I7)", () => {
  const verdictJson = JSON.stringify({ documentId: "c".repeat(32), verdict: "PASS", isolation: "x", findings: [], removed: { hiddenItems: 0 }, reputation: "ok" });

  it("never posts a typed URL when the reader is not configured, and says so once", async () => {
    let calls = 0;
    const fake = (async () => { calls += 1; return new Response(verdictJson); }) as unknown as typeof fetch;
    const panel = new DocumentAttachments(new ReaderHttp("http://r", "", fake));
    expect(await panel.submitTypedLinks("pay per https://a.com/invoice", "chat-1")).toEqual([expect.stringMatching(/not set up for this page/)]);
    expect(await panel.submitTypedLinks("and https://b.com", "chat-1")).toEqual([]);
    expect(calls).toBe(0);
  });

  it("submitLink itself refuses to post when not configured", async () => {
    let calls = 0;
    const fake = (async () => { calls += 1; return new Response(verdictJson); }) as unknown as typeof fetch;
    const panel = new DocumentAttachments(new ReaderHttp("http://r", "", fake));
    await expect(panel.submitLink("https://a.com", "chat-1")).rejects.toThrow(/not set up for this page/);
    expect(calls).toBe(0);
  });

  it("posts each typed URL when configured", async () => {
    const urls: string[] = [];
    const fake = (async (url: string, init: RequestInit) => { urls.push(String(init.body)); return new Response(verdictJson); }) as unknown as typeof fetch;
    const panel = new DocumentAttachments(new ReaderHttp("http://r", "tok", fake));
    const results = await panel.submitTypedLinks("see https://a.com and https://b.com", "chat-1");
    expect(results.map((r) => (typeof r === "string" ? r : `${r.label} ${r.verdict} ${r.kind}`))).toEqual([
      "https://a.com PASS link",
      "https://b.com PASS link",
    ]);
    expect(urls).toEqual([JSON.stringify({ url: "https://a.com" }), JSON.stringify({ url: "https://b.com" })]);
    expect(await panel.submitTypedLinks("no links here", "chat-1")).toEqual([]);
  });
});

describe("DocumentAttachments confirm", () => {
  it("asks the chat server once, marks a FLAG document confirmed and returns it; null on failure", async () => {
    let fail = false;
    const urls: string[] = [];
    const flag = JSON.stringify({ documentId: "e".repeat(32), verdict: "FLAG", isolation: "x", findings: [], removed: { hiddenItems: 0 }, reputation: null });
    const fake = (async (url: string) => {
      urls.push(url);
      return fail ? new Response("{}", { status: 409 }) : new Response(flag);
    }) as unknown as typeof fetch;
    const docs = new DocumentAttachments(new ReaderHttp("http://r", "tok", fake), new ChatDocumentsHttp("http://c/", "chat-tok", fake));
    const added = await docs.upload(new File(["%PDF"], "f.pdf"), "chat-1");
    const before = urls.length;
    const updated = await docs.confirm(added.documentId);
    expect(updated !== "expired" && updated?.confirmed).toBe(true);
    expect(updated !== "expired" && updated?.documentId).toBe(added.documentId);
    expect(urls.slice(before)).toEqual([`http://c/documents/${"e".repeat(32)}/continue`]);
    fail = true;
    expect(await docs.confirm(added.documentId)).toBeNull();
    expect(await docs.confirm("unknown")).toBeNull();
  });
});

describe("a document the chat server no longer has", () => {
  const notFound = () => new Response(JSON.stringify({ error: { code: "DOCUMENT_NOT_FOUND", message: "Unknown or expired document." } }), { status: 404 });

  it("Continue anyway says expired", async () => {
    const flag = JSON.stringify({ documentId: "e".repeat(32), verdict: "FLAG", isolation: "x", findings: [], removed: { hiddenItems: 0 }, reputation: null });
    let restarted = false;
    const fake = (async () => (restarted ? notFound() : new Response(flag))) as unknown as typeof fetch;
    const docs = new DocumentAttachments(new ReaderHttp("http://r", "tok", fake), new ChatDocumentsHttp("http://c", "chat-tok", fake));
    const added = await docs.upload(new File(["%PDF"], "f.pdf"), "chat-1");
    restarted = true;
    expect(await docs.confirm(added.documentId)).toBe("expired");
  });

  it("ChatDocumentsHttp throws DocumentExpiredError for an unknown document", async () => {
    await expect(new ChatDocumentsHttp("http://c", "t", (async () => notFound()) as unknown as typeof fetch).confirm("e".repeat(32))).rejects.toBeInstanceOf(DocumentExpiredError);
    const refused = (async () => new Response(JSON.stringify({ error: { code: "DOCUMENT_REJECTED" } }), { status: 409 })) as unknown as typeof fetch;
    await expect(new ChatDocumentsHttp("http://c", "t", refused).confirm("e".repeat(32))).rejects.toThrow(/failed the safety check/);
  });

  it("a read that found no document is recognised from the tool result", () => {
    expect(documentExpiredIn("read_document", { ok: false, error: { code: "DOCUMENT_NOT_FOUND", message: "x" } })).toBe(true);
    expect(documentExpiredIn("read_document", { ok: false, error: { code: "DOCUMENT_READER_UNAVAILABLE", message: "x" } })).toBe(false);
    expect(documentExpiredIn("read_document", { ok: true, result: {} })).toBe(false);
    expect(documentExpiredIn("check_transfer", { ok: false, error: { code: "DOCUMENT_NOT_FOUND" } })).toBe(false);
    expect(DOCUMENT_EXPIRED).toMatch(/not available any more\. Upload it again\.$/);
  });
});

describe("readableAttachmentIds", () => {
  const v = (documentId: string, verdict: "PASS" | "FLAG" | "REJECT", confirmed?: boolean) =>
    ({ documentId, verdict, isolation: "", findings: [], removed: { hiddenItems: 0 }, reputation: null, label: "f", kind: "file", ...(confirmed ? { confirmed } : {}) }) as PanelVerdict;

  it("reads PASS and confirmed FLAG documents, never REJECT or an unconfirmed FLAG, each once", () => {
    expect(readableAttachmentIds([v("a", "PASS"), v("b", "FLAG"), v("c", "FLAG", true), v("d", "REJECT"), v("a", "PASS")])).toEqual(["a", "c"]);
    expect(readableAttachmentIds([])).toEqual([]);
  });
});

describe("the size limit the page states", () => {
  it("is the document reader's own limit (reader/limits.py MAX_INPUT_BYTES)", () => {
    const limits = readFileSync(new URL("../../../../../../packages/security/document_reader/reader/limits.py", import.meta.url), "utf8");
    const bytes = Number(/^MAX_INPUT_BYTES = ([0-9_]+)$/m.exec(limits)?.[1]?.replaceAll("_", ""));
    expect(bytes).toBeGreaterThan(0);
    expect(readerErrorMessage(413, { code: "TOO_LARGE" })).toBe(`This file is too big (over ${bytes / 1_000_000} MB).`);
  });
});

describe("a payment value's cut-out", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  it("comes from the chat server with the page's token, as a blob: URL of a PNG", async () => {
    const seen: [string, RequestInit | undefined][] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      seen.push([url, init]);
      return new Response(PNG, { status: 200, headers: { "Content-Type": "image/png" } });
    }) as unknown as typeof fetch;
    const url = await new ChatDocumentsHttp("http://chat/", "tok", fake).crop("d 1", 2);
    expect(url.startsWith("blob:")).toBe(true);
    URL.revokeObjectURL(url);
    expect(seen[0]?.[0]).toBe("http://chat/documents/d%201/crops/2");
    expect((seen[0]?.[1]?.headers as Record<string, string>)["X-Chat-Token"]).toBe("tok");
  });
  it("is refused when the answer is not a PNG, and the attachments give null instead", async () => {
    const html = (async () => new Response("<b>x</b>", { status: 200, headers: { "Content-Type": "text/html" } })) as unknown as typeof fetch;
    await expect(new ChatDocumentsHttp("http://chat", "tok", html).crop("d1", 1)).rejects.toThrow();
    const missing = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    const attachments = new DocumentAttachments(new ReaderHttp("http://r", "t"), new ChatDocumentsHttp("http://chat", "tok", missing));
    expect(await attachments.crop("d1", 1)).toBeNull();
    expect(await new DocumentAttachments(new ReaderHttp("http://r", "t")).crop("d1", 1)).toBeNull();
  });
});


describe("links and the private connection (#260)", () => {
  it("a link the private connection could not open is PrivateLinkError; allowDirect goes only with the user's click", async () => {
    const bodies: unknown[] = [];
    const fake = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { code: "PRIVATE_CONNECTION", message: "server words" } }, { status: 503 });
    }) as unknown as typeof fetch;
    const http = new ReaderHttp("http://r", "t", fake);
    await expect(http.submitLink("https://a.com", "chat-1")).rejects.toBeInstanceOf(PrivateLinkError);
    await expect(http.submitLink("https://a.com", "chat-1", true)).rejects.toThrow(PRIVATE_LINK_NOT_OPENED);
    expect(bodies).toEqual([{ url: "https://a.com" }, { url: "https://a.com", allowDirect: true }]);
  });

  it("a site the working private connection could not reach is not called a broken connection", async () => {
    const fake = (async () => Response.json({ error: { code: "PRIVATE_CONNECTION", message: "server words", reason: "unreachable" } }, { status: 503 })) as unknown as typeof fetch;
    const http = new ReaderHttp("http://r", "t", fake);
    await expect(http.submitLink("https://a.com", "chat-1")).rejects.toThrow(PRIVATE_LINK_UNREACHABLE);
    // Through submitTypedLinks the message gets these words, and the chat still offers Retry and the direct button.
    const docs = new DocumentAttachments(http);
    const results = await docs.submitTypedLinks("see https://a.com", "chat-1");
    expect(results).toEqual([PRIVATE_LINK_UNREACHABLE]);
    expect(isPrivateLinkFailure(results[0])).toBe(true);
  });
});
