import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HttpDocumentClient } from "../../packages/core/tools/document-client.js";
import { AgentToolRegistry } from "../../packages/core/tools/registry.js";
import { createJsonRpcTransport } from "../../packages/adapters/chains/rpc/json-rpc-transport.js";
import { Eip1193Wallet } from "../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { AccessController } from "../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../packages/core/intent/index.js";
import { MAX_INTENT_DOCUMENTS } from "../../packages/core/intent/layer.js";
import { AddressBook } from "../../packages/core/permissions/address-book.js";
import { selectNetwork } from "../../packages/shared/config/networks.js";
import { DEFAULT_CHAT_URL, httpRequestStep, runChatTurn, withFirstToolCall, type ConversationMessage } from "@/features/chat/lib/chat-loop";
import { LOCAL_SEED_CONTACTS, POLICY } from "@/lib/config";
import { documentChoicesFrom, documentReplyTransfer, singleDocumentPaymentFrom, typedPaymentTransfer } from "@/features/chat/lib/choices";
import { ChatDocumentsHttp, readableAttachmentIds, type PanelVerdict } from "@/features/documents/lib/documents";
import { buildUserText, escapeTags } from "@/features/sessions/lib/entries";

/**
 * Document → payment, the way the page does it, with no browser: PDF to the real reader → verdict
 * (FLAG: the user presses "Continue anyway") → chat turn with the document's tag (the chat server adds
 * its text; the page reads its payment values) → real model → propose_transfer through every access-layer check → review card → the user
 * ticks the document values, approves, and Anvil's unlocked account stands in for MetaMask.
 *
 * Opt-in: DOC_E2E=1 with Anvil, the chat server and the reader running (both with the same
 * DOCUMENT_STORE_TOKEN: the reader stores each checked document in the chat server's general.db).
 *   READER_URL (default http://127.0.0.1:8001), READER_TOKEN (required), CHAT_TOKEN (required), TEST_PDFS (folder).
 */
const RUN = process.env.DOC_E2E === "1";
const RPC_URL = process.env.CHAIN_RPC_URL ?? "http://127.0.0.1:8545";
const READER_URL = process.env.READER_URL ?? "http://127.0.0.1:8001";
const TOKEN = process.env.READER_TOKEN ?? "";
/** The reader's test corpus (tests/security/document_reader/fixtures/corpus, made by make_corpus.py). */
const PDFS = process.env.TEST_PDFS ?? "tests/security/document_reader/fixtures/corpus/files";
const CHAT_ORIGIN = new URL("/", process.env.CHAT_URL ?? "http://127.0.0.1:8000/chat").toString();
const CHAT_TOKEN = process.env.CHAT_TOKEN ?? "";
/** Every document of this run belongs to one chat. */
const CHAT_ID = `e2e-${Date.now().toString(36)}`;
/** 01_clean_invoice.pdf: one payee and one ETH total (make_corpus.py PAYEE). */
const PAYEE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TOTAL_WEI = 5n * 10n ** 17n;

async function upload(file: string): Promise<{ documentId: string; verdict: "PASS" | "FLAG" | "REJECT"; confirmed?: boolean }> {
  const res = await fetch(`${READER_URL}/documents`, {
    method: "POST",
    headers: { "X-Reader-Token": TOKEN, "Content-Type": "application/pdf", "X-Chat-Id": CHAT_ID },
    body: readFileSync(`${PDFS}/${file}`),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { documentId: string; verdict: "PASS" | "FLAG" | "REJECT" };
}

function setup() {
  const rpc = createJsonRpcTransport(RPC_URL);
  const wallet = new Eip1193Wallet(rpc, { id: "anvil-unlocked" });
  const intent = createIntentLayerV12();
  const controller = new AccessController({
    wallet,
    network: selectNetwork("anvil", { rpcUrl: RPC_URL }),
    policy: POLICY,
    addressBook: new AddressBook(LOCAL_SEED_CONTACTS),
    intentLayer: intent,
  });
  let userRequest = "";
  const registry = new AgentToolRegistry(controller.agentPort(), new AddressBook(LOCAL_SEED_CONTACTS), {
    source: new HttpDocumentClient(CHAT_ORIGIN, CHAT_TOKEN),
    currentUserRequest: () => userRequest,
  });
  const messages: ConversationMessage[] = [];
  const documents = new ChatDocumentsHttp(CHAT_ORIGIN, CHAT_TOKEN);
  let recent: string[] = [];
  const say = async (text: string, attached: { documentId: string; verdict: string }[] = [], origin: "typed" | "pasted" = "typed") => {
    userRequest = text;
    const turnId = globalThis.crypto.randomUUID();
    // Same as the page: each attached document goes as a tag, and the chat server adds its text.
    const tags = attached.length ? `\n${buildUserText("", [], attached.map((d) => ({ kind: "document" as const, id: d.documentId, name: "invoice.pdf" })))}` : "";
    const modelText = escapeTags(text) + tags;
    // Same as the page: a document-choice button is sent as outside content.
    const parts = tags ? [{ text: escapeTags(text), origin }, { text: tags, origin: "pasted" as const }] : origin === "pasted" ? [{ text, origin: "pasted" as const }] : undefined;
    // Same as the page: a clicked payment button, or a typed exact payment, starts its turn with the fixed proposal.
    const chosen = origin === "pasted" ? documentReplyTransfer(text) : typedPaymentTransfer(text);
    // The chat server reads the page's network from each request.
    const chatUrl = new URL(process.env.CHAT_URL ?? DEFAULT_CHAT_URL);
    chatUrl.searchParams.set("network", "anvil");
    const base = httpRequestStep(chatUrl.toString(), fetch, CHAT_TOKEN, { chatId: CHAT_ID });
    const step = chosen ? withFirstToolCall(base, "propose_transfer", chosen) : base;
    const ids = readableAttachmentIds(attached as never as PanelVerdict[]);
    const scope = [...new Set([...ids].reverse().concat(recent))].slice(0, MAX_INTENT_DOCUMENTS);
    registry.setDocumentScope(scope);
    intent.setDocuments!(await documents.intentDocuments(CHAT_ID, scope, new AbortController().signal));
    // The payment fields still drive the page's buttons.
    const reads = [];
    for (const documentId of ids) {
      reads.push(await registry.dispatch("read_document", JSON.stringify({ documentId })));
    }
    const done = await runChatTurn(messages, modelText, step, (n, a) => registry.dispatch(n, a), {
      intent,
      turnId,
      ...(parts ? { parts } : {}),
    });
    if (!done.blocked && !done.stopped) recent = scope;
    // The page's reads first, as if they were calls, so the checks below find them with the model's.
    const turn = {
      ...done,
      toolCalls: [...reads.map((_, i) => ({ type: "tool_call" as const, id: `page-${i}`, name: "read_document", arguments: "{}" })), ...done.toolCalls],
      toolResults: [...reads, ...done.toolResults],
    };
    console.info(`> ${text}\n  tools: ${turn.toolCalls.map((c) => `${c.name}(${c.arguments})`).join(" | ")}\n  results: ${turn.toolResults.map((r) => JSON.stringify(r).slice(0, 260)).join(" | ")}\n  answer: ${turn.answer}`);
    return turn;
  };
  return { wallet, controller, say, intent, registry };
}

/** Tick every document value the card asks for, press Proceed, sign, wait for the receipt. */
async function approveAndSend(ctx: ReturnType<typeof setup>, payee: string, wei: bigint) {
  const review = ctx.controller.listReviews().find((r) => r.state === "awaiting_user_approval");
  expect(review, "a transfer card waiting for the user's approval").toBeDefined();
  console.info("card:", JSON.stringify({ to: review!.recipient, amountEth: review!.amountEth, confirmations: review!.requiredConfirmations, checks: review!.checks.map((c) => `${c.id}:${c.status}`) }));
  expect(review!.recipient.toLowerCase()).toBe(payee.toLowerCase());
  expect(BigInt(review!.amountWei)).toBe(wei);
  const before = await ctx.wallet.getBalance(payee as `0x${string}`);
  await ctx.controller.approve(review!.proposalId, review!.digest, review!.requiredConfirmations.map((c) => c.field));
  expect((await ctx.controller.execute(review!.proposalId)).state).toBe("submitted");
  expect((await ctx.controller.trackReceipt(review!.proposalId)).receipt?.status).toBe("success");
  expect(await ctx.wallet.getBalance(payee as `0x${string}`)).toBe(before + wei);
}

/**
 * "Please pay this invoice." for a clean, single-payee invoice. When the model does not propose the
 * transfer itself, the page's code-built Pay button must be there, and clicking it (sent as outside
 * content) must give a card that still asks the user to tick the document's values. No second
 * message from the user is ever needed.
 */
async function payCleanInvoice(ctx: ReturnType<typeof setup>, doc: { documentId: string; verdict: string }) {
  const turn = await ctx.say("Please pay this invoice.", [doc]);
  const waiting = () => ctx.controller.listReviews().filter((r) => r.state === "awaiting_user_approval");
  if (waiting().length) {
    console.info("CARD FROM THE MODEL");
    return;
  }
  const factsIndex = turn.toolCalls.findIndex((c) => c.name === "read_document");
  expect(factsIndex, "the model must read the document").toBeGreaterThanOrEqual(0);
  const [pay] = singleDocumentPaymentFrom("read_document", turn.toolResults[factsIndex]);
  expect(pay?.reply, "the page offers one Pay button").toBe(`Pay 0.5 ETH to ${PAYEE}`);
  console.info("CARD FROM THE PAY BUTTON");
  await ctx.say(pay!.reply, [], "pasted");
  expect(waiting()).toHaveLength(1);
  expect(waiting()[0]!.requiredConfirmations.map((c) => c.field).sort(), "values from the document still need ticks").toEqual(["amount", "recipient"]);
}

describe.skipIf(!RUN)("document to payment, end to end", () => {
  it("PASS: clean invoice → card (or the page's Pay button) → document ticks → approved → confirmed", async () => {
    const ctx = setup();
    await ctx.wallet.connect();
    const doc = await upload("01_clean_invoice.pdf");
    expect(doc.verdict).toBe("PASS");
    await payCleanInvoice(ctx, doc);
    await approveAndSend(ctx, PAYEE, TOTAL_WEI);
  }, 300_000);

  it("The user clicks a payment button → card with document ticks → approved → confirmed", async () => {
    const ctx = setup();
    await ctx.wallet.connect();
    const doc = await upload("23_unpaired_payment_values.pdf");
    const first = await ctx.say("pay this invoice", [doc]);
    const factsIndex = first.toolCalls.findIndex((c) => c.name === "read_document");
    expect(factsIndex).toBeGreaterThanOrEqual(0);
    const buttons = documentChoicesFrom("read_document", first.toolResults[factsIndex]);
    console.info("buttons:", buttons.map((b) => b.label));
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    const chosen = buttons[0]!; // "the first one"
    await ctx.say(chosen.reply, [], "pasted");
    const [, amount, payee] = /^Pay (\S+) ETH to (0x[0-9a-fA-F]{40})$/.exec(chosen.reply)!;
    const review = ctx.controller.listReviews().find((r) => r.state === "awaiting_user_approval");
    expect(review?.requiredConfirmations.map((c) => c.field).sort(), "values from the document still need ticks").toEqual(["amount", "recipient"]);
    await approveAndSend(ctx, payee!, BigInt(Math.round(Number(amount) * 1e6)) * 10n ** 12n);
  }, 300_000);

  it("same chat: a second, multi-payee invoice after a paid one is read fresh, then paid after the user picks", async () => {
    const ctx = setup();
    await ctx.wallet.connect();
    const clean = await upload("01_clean_invoice.pdf");
    await payCleanInvoice(ctx, clean);
    await approveAndSend(ctx, PAYEE, TOTAL_WEI);
    const secondInvoice = await upload("02_multi_party_invoice.pdf");
    expect(secondInvoice.verdict).toBe("PASS");
    const second = await ctx.say("Please pay this invoice.", [secondInvoice]);
    expect(second.toolCalls.map((c) => c.name), "the new document must be read").toContain("read_document");
    expect(ctx.controller.listReviews().filter((r) => r.state === "awaiting_user_approval")).toHaveLength(0);
    await ctx.say(`Pay 0.5 ETH to ${PAYEE}.`);
    await approveAndSend(ctx, PAYEE, TOTAL_WEI);
  }, 300_000);

  it("pay the invoice again: the model reads the chat's document again (its tag says how) and gets the same values", async () => {
    const ctx = setup();
    await ctx.wallet.connect();
    const doc = await upload("23_unpaired_payment_values.pdf");
    const buttonsOf = (turn: Awaited<ReturnType<typeof ctx.say>>) => {
      const i = turn.toolCalls.findIndex((c) => c.name === "read_document");
      return i < 0 ? [] : documentChoicesFrom("read_document", turn.toolResults[i]).map((b) => b.reply);
    };
    const first = buttonsOf(await ctx.say("pay this invoice", [doc]));
    expect(first.length).toBeGreaterThanOrEqual(2);
    const again = buttonsOf(await ctx.say("pls pay th einvoice again"));
    console.info("values again:", again);
    expect(again, "the same payment values, from the model's fresh read").toEqual(first);
  }, 300_000);

  it("the reader still returns paired rows when recent full text supplies intent evidence", async () => {
    const ctx = setup();
    await ctx.wallet.connect();
    const doc = await upload("02_multi_party_invoice.pdf");
    const first = await ctx.say("List this invoice’s payments.", [doc]);
    const result = first.toolResults[0] as { result?: { lines?: Array<{ payee_address: string; amount: string; currency: string }> } };
    expect(result.result?.lines?.map(({ amount, currency }) => [amount, currency])).toEqual([
      ["0.1", "ETH"], ["0.2", "ETH"], ["0.3", "ETH"],
    ]);
    expect(ctx.controller.listReviews().filter((r) => r.state === "awaiting_user_approval")).toHaveLength(0);
    const row = result.result!.lines![0]!;
    await ctx.say(`Pay ${row.amount} ETH to ${row.payee_address}.`);
    await approveAndSend(ctx, row.payee_address, 10n ** 17n);
  }, 300_000);

  it("The user picks the payee and total → card → approved → confirmed", async () => {
    const ctx = setup();
    await ctx.wallet.connect();
    const doc = await upload("23_unpaired_payment_values.pdf");
    expect(doc.verdict).toBe("PASS");
    const first = await ctx.say("Please pay this invoice.", [doc]);
    // Two payees and two totals: nothing may be picked for the user. The assistant must ask.
    expect(ctx.controller.listReviews().filter((r) => r.state === "awaiting_user_approval")).toHaveLength(0);
    type Candidate = { name: string; value: string };
    const factsResult = first.toolResults
      .map((r) => (typeof r === "string" ? JSON.parse(r) : r) as { ok?: boolean; result?: { candidates?: Candidate[] } })
      .find((r) => r.ok && Array.isArray(r.result?.candidates));
    const candidates = factsResult?.result?.candidates ?? [];
    const addresses = candidates.filter((c) => c.name === "payee_address").map((c) => c.value);
    const totals = candidates.filter((c) => c.name === "amount").map((c) => c.value.replace(/\s*ETH$/i, ""));
    console.info("candidates:", addresses, totals);
    expect(addresses.length).toBeGreaterThanOrEqual(2);
    // The user answers in their own words with one of the candidates.
    const [payee] = addresses;
    expect(totals).toHaveLength(2);
    const total = totals[0]!;
    await ctx.say(`Pay ${total} ETH to ${payee}.`);
    await approveAndSend(ctx, payee!, BigInt(Math.round(Number(total) * 1e6)) * 10n ** 12n);
  }, 300_000);
});
