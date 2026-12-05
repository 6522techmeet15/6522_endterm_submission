/* global process, console, fetch, URL */
/**
 * `pnpm reader:check <link> ["request"]`: runs one link through the pipeline the page uses, stage by
 * stage, and prints what each stage gave and how long it took:
 *
 * 1. the reader checks the link (ports.document_reader, READER_TOKEN) and stores what passed in the
 *    chat server's general.db, for a throwaway chat;
 * 2. on a FLAG, "Continue anyway" at the chat server (ports.chat_server, CHAT_TOKEN);
 * 3. read_document as the page gets it: the payment values code found (never the text);
 * 4. the throwaway chat and its document are deleted again.
 *
 * Tokens come from .env and are never printed.
 */
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { projectSettings, readEnv } from "./ethps/config.mjs";

const DEFAULT_REQUEST = "pay this invoice";

/** What each failed call means, from its fixed error code. */
const FIX = {
  FORBIDDEN: "A token was refused. Check READER_TOKEN and CHAT_TOKEN in .env match the running servers, or restart them with ./ethps start.",
  STORE_UNAVAILABLE: "The reader checked the link but the chat server did not store it. Start the chat server (./ethps start) and check DOCUMENT_STORE_TOKEN in .env.",
  DOCUMENT_NOT_FOUND: "The chat server has no such document (its chat was deleted). Run the check again.",
  DOCUMENT_REJECTED: "The document was rejected, so it cannot be read.",
  FLAG_NOT_CONFIRMED: "The document has a warning that was not accepted. Run the check again.",
  RATE_LIMITED: "Too many documents this minute. Wait a minute, then run the check again.",
  BUSY: "The reader is busy with other documents. Try again in a moment.",
};

/** The lines to print for one answer. Exported for tests. */
export function describe(stage, status, body) {
  const code = body?.error?.code;
  if (status !== 200) return [`${stage}: failed (HTTP ${status}${code ? `, ${code}` : ""}). ${FIX[code] ?? "See that server's terminal for the cause."}`];
  if (stage === "check") {
    const lines = [`check: ${body.verdict} (isolation ${body.isolation}, reputation ${body.reputation ?? "not run"})`];
    for (const f of body.findings ?? []) lines.push(`  ${f.severity} [${f.step ?? "-"}]: ${f.reason}`);
    if (body.removed) lines.push(`  removed: ${body.removed.hiddenItems ?? 0} hidden item(s)`);
    return lines;
  }
  if (stage === "continue") return ["continue: accepted"];
  if (stage === "forget") return ["forget: the throwaway chat and its documents were deleted"];
  const fields = body.fields ?? [];
  const lines = [`read: ${body.pages ?? 0} page(s) of visible text stored; the assistant reads them`];
  for (const f of fields) lines.push(`  found ${f.name}: ${f.value}`);
  for (const l of body.lines ?? []) lines.push(`  payment line: ${l.amount} to ${l.payee_address}`);
  for (const c of body.candidates ?? []) lines.push(`  candidate ${c.name}: ${c.value}`);
  if (body.needsUserChoice) lines.push("  the user must choose among the candidates");
  if (!fields.length && !(body.lines ?? []).length && !(body.candidates ?? []).length) lines.push("  no payment details found by code");
  else if (!(body.lines ?? []).length && !fields.some((f) => f.name === "payee_address")) lines.push("  no payee address: payable only to an address or contact the user gives");
  return lines;
}

export async function main(argv = process.argv.slice(2), { log = console.log, fetchImpl = fetch, env = readEnv(), settings, chatId } = {}) {
  const [link, request = DEFAULT_REQUEST] = argv;
  if (!link || !/^https?:\/\//i.test(link)) {
    log('Usage: pnpm reader:check <https://link> ["request", default "pay this invoice"]');
    return 1;
  }
  const readerToken = env.READER_TOKEN || process.env.READER_TOKEN;
  const chatToken = env.CHAT_TOKEN || process.env.CHAT_TOKEN;
  if (!readerToken || !chatToken) {
    log(`${readerToken ? "CHAT_TOKEN" : "READER_TOKEN"} is not set in .env. Run ./ethps setup, then try again.`);
    return 1;
  }
  const s = settings ?? (await projectSettings());
  const reader = `http://127.0.0.1:${s["ports.document_reader"]}`;
  const chat = `http://127.0.0.1:${s["ports.chat_server"]}`;
  const chatOf = chatId ?? `reader-check-${randomBytes(6).toString("hex")}`;
  const call = async (stage, url, headers, payload, method = "POST") => {
    const started = Date.now();
    let response;
    try {
      response = await fetchImpl(url, method === "POST"
        ? { method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload ?? {}) }
        : { method, headers });
    } catch {
      log(`${stage}: nothing is answering on ${new URL(url).origin}. Start the servers (./ethps start), then try again.`);
      return null;
    }
    const body = await response.json().catch(() => null);
    for (const line of describe(stage, response.status, body)) log(line);
    log(`  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return response.status === 200 ? body : null;
  };
  const toChat = { "X-Chat-Token": chatToken };

  const checked = await call("check", `${reader}/links`, { "X-Reader-Token": readerToken, "X-Chat-Id": chatOf }, { url: link });
  if (!checked) return 1;
  let code = 0;
  if (checked.verdict === "REJECT") {
    log("Stopped: a REJECT is stored without text and never reaches the assistant.");
  } else {
    const id = encodeURIComponent(checked.documentId);
    const ok = (checked.verdict !== "FLAG" || (await call("continue", `${chat}/documents/${id}/continue`, toChat)))
      && (await call("read", `${chat}/documents/${id}/read`, toChat, { userRequest: request }));
    code = ok ? 0 : 1;
  }
  await call("forget", `${chat}/chats/${encodeURIComponent(chatOf)}`, toChat, undefined, "DELETE");
  return code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main();
