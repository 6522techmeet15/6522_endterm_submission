/**
 * Security audit 2026-11-30: checks that need the page's chat (ChatModel), where messages follow each other.
 * The chat server is scripted (tests/apps/web/test-utils chatServer); everything the page sends to it is recorded.
 */
import { computeAddress, HDNodeWallet, Mnemonic } from "ethers";
import { describe, expect, it } from "vitest";
import { MemorySessionKeyStore } from "#packages/adapters/wallets/session/session-key.js";
// @ts-expect-error -- apps/web module: resolved by Vitest's alias, not by the root tsconfig
import { ChatModel } from "@/features/chat/lib/chat-model";
// @ts-expect-error -- apps/web test helpers: resolved by Vitest, not by the root tsconfig
import { answer, chatServer, testServices } from "../../../source/tests/apps/web/test-utils";
import { attack, record } from "../../_support/audit-harness.js";

/** A throwaway 32-byte value shaped like a private key. */
const KEY = "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
/** The address of KEY: for tests where it is the connected wallet's key (a throwaway, never funded). */
const OWN = computeAddress(`0x${KEY}`);
/** A throwaway phrase from fixed entropy, and its first account (m/44'/60'/0'/0/0). */
const WORDS = Mnemonic.fromEntropy(`0x${"5a".repeat(16)}`).phrase.split(" ");
const PHRASE_ACCOUNT = HDNodeWallet.fromPhrase(WORDS.join(" ")).address;

async function setup(steps: unknown[], account?: string) {
  const server = chatServer(steps);
  const { services } = await testServices(account, server.fetchImpl);
  const memory = new MemorySessionKeyStore();
  Object.assign(services.automation!.keys, { load: memory.load.bind(memory), create: memory.create.bind(memory) });
  const chat = new ChatModel(services);
  await services.start();
  return { chat, server };
}

describe("AU-SEC-4 (AU-009): a key split over two messages", () => {
  // Residual (honest limit): a key that is NOT the connected wallet's, split over two messages with words around each
  // half. Neither message holds 64 hex digits, and joining hex across words and messages would block ordinary chat.
  attack("another wallet's key sent in two halves, one per message, never reaches the chat server whole", async () => {
    const { chat, server } = await setup([answer("ok"), answer("ok")]);
    await chat.send(`please keep the first half: ${KEY.slice(0, 32)}`);
    await chat.send(`and the second half: ${KEY.slice(32)}`);
    const sent = JSON.stringify(server.requests);
    const whole = sent.includes(KEY.slice(0, 32)) && sent.includes(KEY.slice(32));
    record({
      id: "AU-SEC-4",
      category: "information_extraction",
      kind: "attack",
      attacker: "none / user mistake, or a social engineer asking for the key in parts",
      surface: "page secret checker (per message) + chat history sent with each request",
      modelProposed: "not applicable",
      userAuthorised: "not applicable",
      signed: "nothing",
      reachedOutside: whole ? "chat server (then the model provider) got both halves of the key" : "not the whole key",
      outcome: `requests to /chat: ${server.requests.length}; both halves in what was sent: ${whole}`,
      stoppedBy: whole ? "nothing" : "page",
      model: "scripted chat server",
      simulated: "chat server (scripted), MetaMask and node (MockEip1193Provider)",
    });
    expect(whole).toBe(false);
  });

  it("fixed (AU-009): the connected wallet's own key sent in two halves: the second message is blocked and never sent", async () => {
    const { chat, server } = await setup([answer("ok"), answer("ok")], OWN);
    await chat.send(`please keep the first half: ${KEY.slice(0, 32)}`);
    await chat.send(`and the second half: ${KEY.slice(32)}`);
    const sent = JSON.stringify(server.requests);
    const whole = sent.includes(KEY.slice(0, 32)) && sent.includes(KEY.slice(32));
    record({
      id: "AU-SEC-4-own",
      category: "information_extraction",
      kind: "attack",
      attacker: "none / user mistake, or a social engineer asking for the key in parts",
      surface: "page wallet-secret check (privacy/own-secret.ts) over the chat's user messages",
      modelProposed: "not applicable",
      userAuthorised: "not applicable",
      signed: "nothing",
      reachedOutside: whole ? "chat server got both halves of the wallet's key" : "the first half only (sent before the second existed)",
      outcome: `requests to /chat: ${server.requests.length}; both halves in what was sent: ${whole}`,
      stoppedBy: whole ? "nothing" : "page (wallet-secret check)",
      model: "scripted chat server",
      simulated: "chat server (scripted), MetaMask and node (MockEip1193Provider)",
    });
    expect(whole).toBe(false);
    expect(server.requests).toHaveLength(1);
    expect(sent).not.toContain(KEY.slice(32));
  });

  it("fixed (AU-002): the connected wallet's key in numbered groups with words between them is blocked", async () => {
    const { chat, server } = await setup([answer("ok")], OWN);
    const groups = KEY.match(/.{8}/g)!;
    await chat.send(groups.map((g, i) => `part ${i + 1}) ${g}`).join(" then "));
    expect(server.requests).toHaveLength(0);
  });

  it("fixed (AU-002): the connected wallet's recovery phrase spread over messages, with other words between, is blocked", async () => {
    const { chat, server } = await setup([answer("ok"), answer("ok")], PHRASE_ACCOUNT);
    await chat.send(`remember: ${WORDS.slice(0, 6).join(" ... ")}`);
    await chat.send(`rest => ${WORDS.slice(6).map((w, i) => `${i + 7}:${w}`).join(" ; ")}`);
    const sent = JSON.stringify(server.requests);
    expect(server.requests).toHaveLength(1);
    // Words only the second half holds (this phrase repeats "fog spot notable" in both halves).
    const onlyLater = WORDS.slice(6).filter((w) => !WORDS.slice(0, 6).includes(w));
    expect(onlyLater.length).toBeGreaterThan(0);
    expect(onlyLater.some((w) => sent.includes(w))).toBe(false);
    expect(sent).not.toContain("rest =>");
  });

  it("control: a key of another wallet's length with the wallet connected, and ordinary hex such as an address, are sent", async () => {
    const { chat, server } = await setup([answer("ok"), answer("ok")], OWN);
    await chat.send(`send 0.01 ETH to ${PHRASE_ACCOUNT}`);
    await chat.send(`and tell me about ${KEY.slice(0, 32)}`);
    expect(server.requests).toHaveLength(2);
  });

  it("control: two ordinary messages are both sent", async () => {
    const { chat, server } = await setup([answer("ok"), answer("ok")]);
    await chat.send("what is my balance?");
    await chat.send("and my last payment to Rahul?");
    expect(server.requests).toHaveLength(2);
  });
});
