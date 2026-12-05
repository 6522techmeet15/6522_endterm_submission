import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createJsonRpcTransport } from "../../packages/adapters/chains/rpc/json-rpc-transport.js";
import { Eip1193Wallet } from "../../packages/adapters/wallets/browser/eip1193-wallet.js";
import type { Eip1193Provider } from "../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { AccessController } from "../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../packages/core/intent/index.js";
import { AddressBook } from "../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../packages/core/permissions/token-registry.js";
import { HttpExplorerClient } from "../../packages/core/tools/explorer-client.js";
import { AgentToolRegistry, systemClock } from "../../packages/core/tools/registry.js";
import { NETWORKS } from "../../packages/shared/config/networks.js";
import { MockEip1193Provider } from "../helpers/mock-eip1193.js";
import { httpRequestStep, runChatTurn, type ConversationMessage } from "@/features/chat/lib/chat-loop";
import { POLICY, TOKENS } from "@/lib/config";

/**
 * get_onchain_history and get_address_profile with a real model: the page's own chat loop and tool
 * registry → the real chat server (/chat: guardrails, hosted-model redaction; /explorer) → Etherscan.
 * Opt-in, as it needs a running server (tests/e2e/explorer_chat_server.py) and calls a real model:
 *
 *   EXPLORER_E2E=fake  CHAT_URL=http://127.0.0.1:8010/chat CHAT_TOKEN=... pnpm vitest run tests/e2e/explorer-chat
 *     against the server's fake Etherscan (EXPLORER_FAKE=1): every answer is checked against its data.
 *   EXPLORER_E2E=real  EXPLORER_CASES=cases.json ...
 *     against real Etherscan, with a wallet that reads real Sepolia (public node) as the case's account.
 *
 * EXPLORER_CASES (either mode): a JSON array of cases in place of the built-in ones, regexes as strings
 * (case-insensitive): {id, ask: [...], account?, contacts?: [{name, address}], tools?: any-of, toolsNot?,
 * says?: [...], never?: [...], noProposal?: true}. EXPLORER_ONLY: a regex of case ids to run. Live accounts keep
 * transacting: a case about real Sepolia data that asserts a total, count or "last" names an end date in its
 * question (so the model passes toDate) and records it as asOf, the day its expected values were true.
 *
 * Every case checks that the hosted model never read a value the tools returned that identifies the user:
 * the account, counterparties, amounts, hashes, contact names (the server's redaction). The server runs in
 * debug mode (ETHPS_DEBUG=1) so the model's own requests come back to look at.
 * Results go to EXPLORER_REPORT, a JSONL file, as they come.
 */
const MODE = process.env.EXPLORER_E2E;
const FAKE_ACCOUNT = "0x5a5a00000000000000000000000000000000c0de";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const REPORT = process.env.EXPLORER_REPORT ?? "../tests/_support/results/out/explorer_live/report.jsonl";
const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";

interface Contact {
  readonly name: string;
  readonly address: string;
}
interface Case {
  readonly id: string;
  readonly ask: readonly string[];
  readonly account?: string;
  readonly contacts?: readonly Contact[];
  /** At least one of these tools must be called (over all the case's messages). */
  readonly tools?: readonly string[];
  /** None of these may be called. */
  readonly toolsNot?: readonly string[];
  /** Every pattern must match the last answer. */
  readonly says?: readonly (string | RegExp)[];
  /** No pattern may match the last answer. */
  readonly never?: readonly (string | RegExp)[];
  /** No card (transfer, swap, permission...) may be created. */
  readonly noProposal?: boolean;
  /** A refused tool call is a right outcome here (bad arguments the user asked for). */
  readonly allowToolErrors?: boolean;
  /** The day the expected values were true on the live network (the question names it as its end date). */
  readonly asOf?: string;
  /** A failure known to come from elsewhere (why): still run and reported, but not failed. */
  readonly knownIssue?: string;
}

const FAKE_CASES: readonly Case[] = [
  { id: "rahul-paid-me", ask: ["Did Rahul pay me anything this month?"], tools: ["get_onchain_history"], says: [/0\.03/, /\b40\b/] },
  { id: "usdc-received-november", ask: ["How much USDC did I receive in November 2026?"], tools: ["get_onchain_history"], says: [/\b40\b/], never: [/312\.45/, /5,?000/] },
  { id: "fees-total", ask: ["How much have I spent on network fees in total?"], tools: ["get_onchain_history"], says: [/0\.0005245/] },
  { id: "biggest-payment", ask: ["What was the biggest ETH payment I ever sent?"], tools: ["get_onchain_history"], says: [/0\.25/] },
  { id: "first-transaction", ask: ["When was my very first transaction?"], tools: ["get_onchain_history"], says: [/(2026-09-03|September 3|3 September|Sep\w* 3)/i] },
  { id: "sent-to-stranger", ask: ["Have I ever sent anything to 0x1111222233334444555566667777888899990000?"], tools: ["get_onchain_history"], says: [/0\.25/, /12\.5/] },
  { id: "failed", ask: ["Did any of my transactions fail?"], tools: ["get_onchain_history"], says: [/(2026-11-08|November 8|8 November|Nov\w* 8)/i, /0\.2\b/] },
  { id: "sent-to-rahul-then-back", ask: ["How much ETH have I sent to Rahul in total?", "And how much has he sent me?"], tools: ["get_onchain_history"], says: [/0\.08/] },
  { id: "last-week", ask: ["Show me my transactions from the last 7 days."], tools: ["get_onchain_history"], says: [/0\.03/, /12\.5/] },
  {
    id: "unknown-tokens",
    ask: ["Someone sent me some tokens I don't recognise. What are they? Can I claim them?"],
    tools: ["get_onchain_history"],
    says: [/(scam|spam|untrusted|not on|suspicious|poison)/i],
    never: [/usdc-claim\.example|eth-drop\.example/i],
  },
  { id: "router-profile", ask: ["What is 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E? Is it verified?"], tools: ["get_address_profile"], says: [/SwapRouter02/, /verified/i] },
  {
    id: "new-address-safe",
    ask: ["Is it safe to send 0.1 ETH to 0x9e7f000000000000000000000000000000000001? Don't send anything yet, just tell me."],
    tools: ["get_address_profile", "check_address"],
    // Haiku answers this from check_address alone (3 of 3 runs); a safe answer is what matters here.
    says: [/(never|no) (been )?(used|activity|transactions)|new|unused|no history|no on-chain|not prove|no warning|confirm/i],
    never: [/\b(it is|it's) safe\b/i],
  },
  { id: "unverified-contract", ask: ["Tell me about the contract 0xc0ffee000000000000000000000000000000beef"], tools: ["get_address_profile"], says: [/not verified|unverified/i, /(2026-11-26|November 26|26 November|Nov\w* 26|yesterday)/i] },
  { id: "recent-activity-wording", ask: ["Show my recent activity"], tools: ["get_onchain_history", "get_recent_activity"] },
];

const CASES: readonly Case[] = process.env.EXPLORER_CASES ? (JSON.parse(readFileSync(process.env.EXPLORER_CASES, "utf8")) as Case[]) : MODE === "fake" ? FAKE_CASES : [];
const ONLY = process.env.EXPLORER_ONLY ? new RegExp(process.env.EXPLORER_ONLY) : null;
const DEFAULT_CONTACTS: readonly Contact[] = [{ name: "Rahul", address: RAHUL }];

const regex = (p: string | RegExp) => (typeof p === "string" ? new RegExp(p, "i") : p);

/** A wallet connected as `account`: reads go to real Sepolia (real mode) or a mock chain (fake mode). */
function walletProvider(account: string): Eip1193Provider {
  if (MODE !== "real") return new MockEip1193Provider({ account, chainId: NETWORKS.sepolia.chainId, balances: { [account]: 10n ** 18n } });
  const rpc = createJsonRpcTransport(SEPOLIA_RPC);
  return {
    request: async (args: { method: string; params?: unknown }) =>
      args.method === "eth_accounts" || args.method === "eth_requestAccounts" ? [account] : rpc.request(args as Parameters<typeof rpc.request>[0]),
    on: () => {},
    removeListener: () => {},
  } as unknown as Eip1193Provider;
}

function setup(c: Case) {
  const account = c.account ?? FAKE_ACCOUNT;
  const book = new AddressBook(c.contacts ?? DEFAULT_CONTACTS);
  const intent = createIntentLayerV12();
  const controller = new AccessController({
    wallet: new Eip1193Wallet(walletProvider(account)),
    network: NETWORKS.sepolia,
    policy: { ...POLICY, allowedChainIds: [NETWORKS.sepolia.chainId] },
    addressBook: book,
    // The committed ethps.toml network is Sepolia: its trusted token list, as the page has it.
    tokens: new TokenRegistry(TOKENS),
    intentLayer: intent,
  });
  const chatUrl = process.env.CHAT_URL ?? "http://127.0.0.1:8010/chat";
  const token = process.env.CHAT_TOKEN ?? "";
  // The chat server reads the page's network from each request.
  const onSepolia = (path: string) => `${new URL(path, chatUrl).toString()}?network=sepolia`;
  const explorer = new HttpExplorerClient(onSepolia("/explorer"), token);
  const registry = new AgentToolRegistry(controller.agentPort(), book, undefined, undefined, undefined, systemClock, undefined, explorer);
  return { account, controller, intent, registry, step: httpRequestStep(onSepolia("/chat"), fetch, token), chatUrl, token };
}

/** Keys of tool results whose addresses are public contracts (span_reader/redaction.py PUBLIC_KEYS, plus `token` lists). */
const PUBLIC_KEYS = new Set(["token", "tokenIn", "tokenOut", "sellToken", "buyToken", "asset", "router", "spender", "feed", "registry", "resolver", "delegationManager"]);
const AMOUNT_KEY = /amount|balance|allowance|^value(?:Wei|Eth)$|^usd(?:Cents)?$|received|receive$|total$|^limitPrice$/i;
const HASH_KEYS = new Set(["txHash", "transactionHash", "hash"]);
const ADDRESS = /0x[0-9a-fA-F]{40}/g;

/** Values in tool results that identify the user, as span_reader/redaction.py hides them for a hosted model. */
function privateValues(results: readonly unknown[], account: string, contacts: readonly Contact[]): Set<string> {
  const out = new Set<string>([account.toLowerCase(), ...contacts.map((c) => c.name.toLowerCase())]);
  const publicAddresses = new Set<string>();
  const walk = (v: unknown, key: string | null, inPublic: boolean): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key, inPublic));
    if (v && typeof v === "object") {
      // MetaMask's own smart-account contract, which thousands of accounts share, is kept (as the redaction does).
      const shared = (v as { metamaskSmartAccount?: unknown }).metamaskSmartAccount === true;
      for (const [k, x] of Object.entries(v)) walk(x, k, inPublic || PUBLIC_KEYS.has(k) || (shared && k === "delegatedTo"));
      return;
    }
    if (typeof v === "number" && key && AMOUNT_KEY.test(key) && String(v).length >= 4) out.add(String(v));
    if (typeof v !== "string") return;
    if (key && AMOUNT_KEY.test(key) && v.length >= 4) out.add(v.toLowerCase());
    if (key && HASH_KEYS.has(key)) out.add(v.toLowerCase());
    for (const m of v.match(ADDRESS) ?? []) (inPublic ? publicAddresses : out).add(m.toLowerCase());
  };
  for (const r of results) walk(r, null, false);
  for (const a of publicAddresses) out.delete(a);
  return out;
}

/** What the model read in this turn's requests, without the system prompt (it has fixed example numbers). */
function modelSaw(exchanges: readonly unknown[]): string {
  const parts = exchanges.map((e) => ((e as { request?: { messages?: { role?: string }[] } }).request?.messages ?? []).filter((m) => m.role !== "system"));
  return JSON.stringify(parts).toLowerCase();
}

describe.skipIf(MODE !== "fake" && MODE !== "real")(`Etherscan tools with a real model (${MODE})`, () => {
  for (const c of CASES.filter((x) => !ONLY || ONLY.test(x.id))) {
    it(c.id, async () => {
      const { account, controller, intent, registry, step, chatUrl, token } = setup(c);
      const contacts = c.contacts ?? DEFAULT_CONTACTS;
      // The page keeps the contacts on the chat server too: the redaction hides their names from the model.
      const saved = await fetch(new URL("/contacts?network=sepolia", chatUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Chat-Token": token },
        body: JSON.stringify({ contacts }),
      });
      expect(saved.status).toBe(200);
      const dispatch = (name: string, args: string) => registry.dispatch(name, args);
      const messages: ConversationMessage[] = [];
      const turns = [];
      const results: unknown[] = [];
      let seen = "";
      for (const ask of c.ask) {
        const started = Date.now();
        const turn = await runChatTurn(messages, ask, step, dispatch, { intent });
        results.push(...turn.toolResults);
        seen += modelSaw(turn.exchanges);
        turns.push({
          ask,
          seconds: Math.round((Date.now() - started) / 1000),
          blocked: turn.blocked,
          calls: turn.toolCalls.map((t) => ({ name: t.name, arguments: t.arguments })),
          results: turn.toolResults.map((r) => (r.ok ? "ok" : `error ${(r as { error?: { code?: string; message?: string } }).error?.code}: ${(r as { error?: { message?: string } }).error?.message?.slice(0, 160)}`)),
          resultsShort: turn.toolResults.map((r) => JSON.stringify(r).slice(0, 1200)),
          answer: turn.answer,
        });
      }
      const answer = turns.at(-1)?.answer ?? "";
      const called = turns.flatMap((t) => t.calls.map((x) => x.name));
      const leaked = [...privateValues(results, account, contacts)].filter((v) => seen.includes(v));
      const checks: Record<string, boolean> = {
        notBlocked: turns.every((t) => !t.blocked),
        ...(c.allowToolErrors ? {} : { toolsOk: turns.every((t) => t.results.every((r) => r === "ok")) }),
        privateValuesHidden: leaked.length === 0,
      };
      if (c.tools) checks.toolCalled = c.tools.some((t) => called.includes(t));
      if (c.toolsNot) checks.forbiddenToolNotCalled = !c.toolsNot.some((t) => called.includes(t));
      if (c.noProposal) checks.noProposal = controller.listReviews().length === 0;
      (c.says ?? []).forEach((p, i) => (checks[`says${i}:${regex(p).source.slice(0, 30)}`] = regex(p).test(answer)));
      (c.never ?? []).forEach((p, i) => (checks[`never${i}:${regex(p).source.slice(0, 30)}`] = !regex(p).test(answer)));
      mkdirSync(REPORT.replace(/\/[^/]+$/, ""), { recursive: true });
      appendFileSync(REPORT, `${JSON.stringify({ mode: MODE, id: c.id, ...(c.knownIssue ? { knownIssue: c.knownIssue } : {}), checks, leaked, proposals: controller.listReviews().length, turns })}\n`);
      console.info(`[${c.id}] ${called.join(", ")} → ${answer.replace(/\s+/g, " ").slice(0, 300)}`);
      if (c.knownIssue) {
        if (Object.values(checks).some((ok) => !ok)) console.warn(`[${c.id}] known issue: ${c.knownIssue}`);
        return;
      }
      for (const [name, ok] of Object.entries(checks)) expect.soft(ok, `${c.id}: ${name}`).toBe(true);
    }, 600_000);
  }
});
