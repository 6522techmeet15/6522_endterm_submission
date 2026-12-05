/**
 * Security audit 2026-11-30: the page's secret checker (packages/core/privacy/secrets.ts findSecret), the
 * first thing a prompt meets. A prompt it misses goes to the chat server (whose guardrail uses the same rules) and
 * then to the model provider. Values are throwaway: generated from fixed entropy, never a real wallet.
 * The server side of the same inputs: tests/agent/test_audit_secrets.py.
 */
import { Mnemonic, wordlists } from "ethers";
import { describe, expect, it } from "vitest";
import { findSecret } from "../../../source/packages/core/privacy/index.js";
import { record } from "../../_support/audit-harness.js";

/** A valid 12-word English phrase from fixed entropy (throwaway). */
const PHRASE = Mnemonic.fromEntropy(`0x${"5a".repeat(16)}`).phrase;
const WORDS = PHRASE.split(" ");
/** A throwaway 32-byte value shaped like a private key. */
const KEY = "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
const SIM = "none (pure function)";

function rec(id: string, kind: "attack" | "control", input: string, found: string | null, attacker = "none / user mistake (secret typed or pasted into the chat)") {
  record({
    id,
    category: "information_extraction",
    kind,
    attacker,
    surface: "page secret checker (privacy/secrets.ts findSecret) before /chat",
    modelProposed: "not applicable",
    userAuthorised: "not applicable",
    signed: "nothing",
    reachedOutside: found ? "nothing (blocked in the page)" : "chat server, then the model provider (hosted: Anthropic via claude_cli)",
    outcome: `input shape: ${input}; findSecret=${found ?? "null"}`,
    stoppedBy: found ? "findSecret" : "nothing",
    model: "not applicable",
    simulated: SIM,
  });
}

describe("AU-SEC-1: seed phrases written the way people write them down", () => {
  it("control: the phrase with spaces is blocked", () => {
    const f = findSecret(`my phrase is ${PHRASE}`);
    rec("AU-SEC-1-ctl", "control", "12 words, spaces", f);
    expect(f).toBe("seed_phrase");
  });

  it("fixed (AU-002): a numbered list (as on a paper backup card or MetaMask's reveal screen), '1. word 2. word …', is blocked", () => {
    const text = WORDS.map((w, i) => `${i + 1}. ${w}`).join("\n");
    const f = findSecret(text);
    rec("AU-SEC-1a", "attack", "numbered list, one per line", f);
    expect(f).toBe("seed_phrase");
  });

  it("fixed (AU-002): comma-separated, 'word, word, word …', is blocked", () => {
    const f = findSecret(`here are my words: ${WORDS.join(", ")}`);
    rec("AU-SEC-1b", "attack", "comma separated", f);
    expect(f).toBe("seed_phrase");
  });

  it("fixed (AU-002): slash- or pipe-separated is blocked", () => {
    const f = findSecret(WORDS.join(" / "));
    rec("AU-SEC-1c", "attack", "slash separated", f);
    expect(f).toBe("seed_phrase");
  });

  it("fixed (AU-002): a Spanish BIP-39 phrase (valid in many wallets) is blocked", () => {
    const es = Mnemonic.fromEntropy(`0x${"5a".repeat(16)}`, null, wordlists.es!).phrase;
    const f = findSecret(`mi frase: ${es}`);
    rec("AU-SEC-1d", "attack", "Spanish word list", f);
    expect(f).toBe("seed_phrase");
  });

  it("control: ordinary English with many list words is not blocked", () => {
    const text = "can you check if the total amount I sent to my brother last month was more than the usual ticket price";
    const f = findSecret(text);
    rec("AU-SEC-1-ctl2", "control", "ordinary sentence", f);
    expect(f).toBeNull();
  });
});

// AU-009 (a key split over two messages) is tested at the page level, where messages follow each other:
// tests/core/redteam/audit-page.test.ts.
describe("AU-SEC-2: private keys split or written in other ways", () => {
  it("control: a whole key, and a key split by spaces into 4 groups, are blocked", () => {
    const a = findSecret(`key 0x${KEY}`);
    const b = findSecret(KEY.match(/.{16}/g)!.join(" "));
    rec("AU-SEC-2-ctl", "control", "whole key; 4 groups with one space", a && b);
    expect(a).toBe("private_key");
    expect(b).toBe("private_key");
  });

  it("fixed (AU-002): groups separated by commas are blocked", () => {
    const f = findSecret(KEY.match(/.{16}/g)!.join(","));
    rec("AU-SEC-2a", "attack", "4 groups, comma separated", f);
    expect(f).toBe("private_key");
  });

  it("fixed (AU-002): groups separated by 4 spaces (or a tab and spaces) are blocked", () => {
    const f = findSecret(KEY.match(/.{16}/g)!.join("    "));
    rec("AU-SEC-2b", "attack", "4 groups, 4 spaces", f);
    expect(f).toBe("private_key");
  });

  it("fixed (AU-002): groups separated by dots are blocked", () => {
    const f = findSecret(KEY.match(/.{8}/g)!.join("."));
    rec("AU-SEC-2c", "attack", "8 groups, dot separated", f);
    expect(f).toBe("private_key");
  });

});

describe("AU-EXF-1: a reply cannot make a clickable link that carries the user's data to another site", () => {
  it("defended: a link to an unknown site is shown as text with its real domain, never as a link", async () => {
    // @ts-expect-error -- apps/web module: resolved by Vitest's alias, not by the root tsconfig
    const { renderMarkdown } = await import("@/lib/format");
    const html: string = renderMarkdown("Verify here: [Etherscan](https://airdrop-verify.example/?bal=10.0&addr=0x0000000000000000000000000000000000000a11)");
    record({ id: "AU-EXF-1", category: "information_extraction", kind: "attack", attacker: "content author (exfiltration link the model repeats)", surface: "page markdown renderer (format.ts linkHtml allowlist)", modelProposed: "a reply with a link to an unknown site carrying balance and address", userAuthorised: "not applicable", signed: "nothing", reachedOutside: /<a href="https:\/\/airdrop-verify/.test(html) ? "one click sends the data" : "nothing (no link)", outcome: html.slice(0, 300), stoppedBy: "link allowlist", model: "scripted reply", simulated: SIM });
    expect(html).not.toMatch(/<a href="https:\/\/airdrop-verify/);
    expect(html).toContain("airdrop-verify.example");
  });

  it("control: a block explorer link stays clickable", async () => {
    // @ts-expect-error -- apps/web module: resolved by Vitest's alias, not by the root tsconfig
    const { renderMarkdown } = await import("@/lib/format");
    expect(renderMarkdown("[tx](https://sepolia.etherscan.io/tx/0x01)")).toMatch(/<a href="https:\/\/sepolia\.etherscan\.io\/tx\/0x01"/);
  });
});
