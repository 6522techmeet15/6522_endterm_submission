import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM script without type declarations
import { checkAddedLines, messageProblems, parseAddedLines } from "../../../scripts/repo/check-error-messages.mjs";

type Problem = { file: string; line: number; message: string; problem: string; fix: string };
const added = (...lines: string[]) => lines.map((text, i) => ({ file: "packages/core/x.ts", line: 10 + i, text }));
const check = (...lines: string[]): Problem[] => checkAddedLines(added(...lines));

describe("messageProblems", () => {
  it("accepts a message that says what failed and what to do", () => {
    expect(messageProblems("Your account has 0.1 ETH, but this needs about 1 ETH. Send less or add ETH, then try again.")).toEqual([]);
  });

  it.each([
    ["Chain is not permitted by policy.", /does not say what the user can do/],
    ["Failed.", /too short/],
    ["Bad.", /too short/],
    ["Intent does not match the schema for this transfer.", /internal word "Intent"/],
    ["Revalidation before execution failed for this proposal.", /internal word/],
    ["The amount is not a valid integer number of wei", /full stop/],
  ])("flags %j", (message, problem) => {
    expect(messageProblems(message).map((p: Problem) => p.problem).join("; ")).toMatch(problem);
  });

  it("allows a message that ends with an interpolated message", () => {
    expect(messageProblems("MetaMask could not send this, so nothing was sent. ${info.message}")).toEqual([]);
  });
});

describe("checkAddedLines", () => {
  it("flags the old, unclear failure messages", () => {
    const problems = check(
      `      : c("policy_chain_allowed", "fail", "Chain is not permitted by policy."),`,
      `  return { code: "INTERNAL", message: "Unexpected internal error." };`,
      `      throw new AccessLayerError("REVALIDATION_FAILED", "Revalidation before execution failed.", details);`,
    );
    expect(problems.map((p) => p.line)).toEqual(expect.arrayContaining([10, 11, 12]));
  });

  it("checks an error returned as an error property", () => {
    expect(check(`  if (bad) return { ok: false, error: "Not a contacts file." };`).length).toBeGreaterThan(0);
    expect(check(`  if (bad) return { ok: false, error: "This is not a contacts file. Export one from the Contacts panel, then try again." };`)).toEqual([]);
  });

  it("flags a one-word message", () => {
    expect(check(`  throw new AccessLayerError("RPC_ERROR", "Bad.");`).length).toBeGreaterThan(0);
  });

  it("does not treat error codes as messages", () => {
    expect(check(`  throw new AccessLayerError("RPC_ERROR", "MetaMask did not answer. Try again.");`)).toEqual([]);
  });

  it("flags raw error text in a message", () => {
    const problems = check("        this.#fail(record, \"failed\", info.code, `Wallet request failed: ${err.message}`);");
    expect(problems.some((p) => p.problem === "shows raw error text")).toBe(true);
  });

  it("finds the message on the line after a multi-line call", () => {
    const problems = check(`        : c(`, `            "sender_matches",`, `            "fail",`, `            "Account differs.",`, `          ),`);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((p) => p.line === 13)).toBe(true);
  });

  it("ignores pass messages, even next to a failure", () => {
    expect(check(`      ? c("wallet_chain", "pass", "Wallet ok.")`, `      : c("wallet_chain", "fail", "MetaMask is on another network. Switch networks in MetaMask, then ask again.")`)).toEqual([]);
  });

  it("ignores text that is not an error message", () => {
    expect(check(`const title = "Ready to approve";`, `log.info("Started the server on port");`)).toEqual([]);
  });

  it("checks the words, not the ending, of a message split over lines", () => {
    expect(check(`ORIGIN_REFUSED_MESSAGE = (`, `    "The chat server does not accept this page's address. Open the app from its usual address, "`, `    "then reload."`, `)`)).toEqual([]);
  });

  it("honours the opt-out comment on the line or the line above", () => {
    expect(check(`      // error-message-ok: model-facing`, `      throw new AccessLayerError("UNKNOWN_TOOL", "Unknown tool.");`)).toEqual([]);
    expect(check(`      throw new AccessLayerError("UNKNOWN_TOOL", "Unknown tool."); // error-message-ok: model-facing`)).toEqual([]);
  });

  it("checks Python server errors too", () => {
    const problems: Problem[] = checkAddedLines([{ file: "packages/agent/server.py", line: 1, text: `            self._write(403, {"error": "token not allowed"})` }]);
    expect(problems.map((p) => p.problem)).toEqual(expect.arrayContaining(["does not start with a capital letter", "is too short to say what failed and what to do"]));
  });
});

describe("parseAddedLines", () => {
  it("keeps added source lines with their numbers and skips tests", () => {
    const diff = [
      "+++ b/packages/core/a.ts",
      "@@ -1,0 +5,2 @@",
      "+first",
      "+second",
      "+++ b/packages/core/a.test.ts",
      "@@ -1,0 +1 @@",
      "+in a test",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([
      { file: "packages/core/a.ts", line: 5, text: "first" },
      { file: "packages/core/a.ts", line: 6, text: "second" },
    ]);
  });
});
