/**
 * The shared secret cases (packages/contracts/detection/secret-cases.json, AU-002): the page's checker must give each
 * the same answer as the chat server's (tests/agent/test_secret_cases.py runs the same file).
 */
import { describe, expect, it } from "vitest";
import shared from "../../../packages/contracts/detection/secret-cases.json" with { type: "json" };
import { findSecret, redactSecrets } from "../../../packages/core/privacy/index.js";

const cases = shared.cases as { name: string; text: string; kind: string | null }[];

describe("shared secret cases: the page", () => {
  it.each(cases)("$name", ({ text, kind }) => {
    expect(findSecret(text)).toBe(kind);
    // What is found is also what is removed from the saved chat.
    if (kind) expect(findSecret(redactSecrets(text))).toBeNull();
    else expect(redactSecrets(text)).toBe(text);
  });
});
