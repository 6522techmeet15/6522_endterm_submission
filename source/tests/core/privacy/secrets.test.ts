import { describe, expect, it } from "vitest";
import { collectPublicHashes, findSecret, redactSecrets, secretBlockedMessage } from "../../../packages/core/privacy/index.js";

// Fake keys are built at run time (prefix + filler) so no key-shaped string sits in the repo.
const fill = (n: number, chars = "aB3xK9mQ") => Array.from({ length: n }, (_, i) => chars[i % chars.length]).join("");
const hex = (n: number) => fill(n, "1f2e8a9b3c4d5e6f");
const PHRASE = `${"abandon ".repeat(11)}about`; // the official BIP-39 test vector, no real wallet

describe("findSecret", () => {
  it.each([
    ["a private key", `my key is 0x${hex(64)}`, "private_key"],
    ["a private key split into groups", `0x${hex(32)} ${hex(32)}`, "private_key"],
    ["a seed phrase", `restore ${PHRASE} please`, "seed_phrase"],
    ["a seed phrase with dashes", PHRASE.replaceAll(" ", "-"), "seed_phrase"],
    ["a seed phrase with spaced dashes", PHRASE.replaceAll(" ", " - "), "seed_phrase"],
    ["an OpenRouter key", `use sk-or-v1-${hex(64)}`, "api_key"],
    ["an OpenAI project key", `sk-proj-${fill(40)}`, "api_key"],
    ["an Anthropic key", `sk-ant-api03-${fill(40)}`, "api_key"],
    ["a GitHub token", `ghp_${fill(36)}`, "api_key"],
    ["an AWS access key", `AKIA${fill(16, "ABCDEFGH23")}`, "api_key"],
    ["a Google API key", `AIza${fill(35)}`, "api_key"],
    ["a Hugging Face token", `hf_${fill(34)}`, "api_key"],
    ["a JWT", `eyJ${fill(20)}.eyJ${fill(20)}.${fill(20)}`, "api_key"],
    ["an Alchemy RPC URL", `https://eth-mainnet.g.alchemy.com/v2/${fill(32)}`, "api_key"],
    ["an Infura RPC URL", `https://mainnet.infura.io/v3/${hex(32)}`, "api_key"],
    ["an extended private key", `xprv${fill(107, "9A1bCdEfGh")}`, "private_key"],
    ["a PEM private key", "-----BEGIN EC PRIVATE KEY-----\nMHcC...", "private_key"],
    ["a keystore file", `{"crypto":{"cipher":"aes-128-ctr","ciphertext":"${hex(64)}"}}`, "keystore"],
    ["an API key in look-alike Cyrillic letters", `ѕk-proj-${fill(40)}`, "api_key"],
  ])("blocks %s", (_name, text, kind) => {
    expect(findSecret(text)).toBe(kind);
  });

  it.each([
    ["an everyday request", "send 0.1 ETH to Rahul tomorrow"],
    ["an address", `send 1 ETH to 0x${hex(40)}`],
    ["a word that holds sk-", `see task-${fill(30)} for details`],
    ["a UUID", "proposal 123e4567-e89b-12d3-a456-426614174000 and 123e4567-e89b-12d3-a456-426614174001"],
    ["a public RPC URL", "use https://eth-mainnet.g.alchemy.com/v2/demo"],
    ["twelve list words that fail the checksum", `${"abandon ".repeat(12).trim()}`],
    ["an AWS-like run inside a longer word", `AKIA${fill(20, "ABCDEFGH23")}`],
  ])("allows %s", (_name, text) => {
    expect(findSecret(text)).toBeNull();
  });

  it("the error names the kind, never the value", () => {
    const key = `sk-proj-${fill(40)}`;
    const message = secretBlockedMessage(findSecret(key)!);
    expect(message).toContain("an API key");
    expect(message).not.toContain(key);
  });
});


describe("hashes a tool result reported", () => {
  const hash = hex(64);
  const other = fill(64, "9b8a2e1f");

  it.each(["digest", "txHash", "hash", "transactionHash", "blockHash"])("a value in %s counts, at any depth, as lowercase hex", (field) => {
    expect(collectPublicHashes({ ok: true, result: [{ [field]: `0x${hash.toUpperCase()}` }] }, new Set())).toEqual(new Set([hash]));
  });

  it("each hash in a list under a hash field counts (a batch's transactionHashes, #524)", () => {
    expect(collectPublicHashes({ result: { transactionHashes: [`0x${hash}`, `0x${other}`] } }, new Set())).toEqual(new Set([hash, other]));
    expect(collectPublicHashes({ transactionHashes: [`0x${hash}`, { note: `0x${other}` }] }, new Set())).toEqual(new Set());
  });

  it("the access layer's sha256: digest counts", () => {
    expect(collectPublicHashes({ digest: `sha256:${hash}` }, new Set())).toEqual(new Set([hash]));
  });

  it.each(["not_found", "unavailable"])("a hash with status %s does not: it is only the model's argument repeated", (status) => {
    expect(collectPublicHashes({ txHash: `0x${hash}`, status, receipt: null }, new Set())).toEqual(new Set());
  });

  it.each(["pending", "confirmed", "reverted"])("a hash with status %s does", (status) => {
    expect(collectPublicHashes({ txHash: `0x${hash}`, status }, new Set())).toEqual(new Set([hash]));
  });

  it("a key in any other field does not", () => {
    expect(collectPublicHashes({ note: `0x${hash}`, txHash: "not a hash" }, new Set())).toEqual(new Set());
  });

  it("a known hash is allowed and kept as written; any other 64 hex is still a key", () => {
    const known = new Set([hash]);
    expect(findSecret(`status of 0x${hash}?`, known)).toBeNull();
    expect(redactSecrets(`status of 0x${hash}?`, known)).toBe(`status of 0x${hash}?`);
    expect(findSecret(`0x${hash} and 0x${other}`, known)).toBe("private_key");
    expect(redactSecrets(`0x${hash} and 0x${other}`, known)).toBe("[redacted] and [redacted]");
  });

  it("a key wrapped around a known hash is still a key", () => {
    expect(findSecret(other.slice(0, 32) + hash + other.slice(32), new Set([hash]))).toBe("private_key");
  });
});
