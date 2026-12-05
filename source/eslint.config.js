import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

// Tests and their helpers (mock wallets, mock tokens, sample tool calls) live in tests/ (#126).
// Product code must never import from there; tests, evaluation and scripts may.
const NO_TEST_HELPERS = { group: ["**/tests/**"], message: "tests/ holds the tests and their helpers; product code must not import from it." };
// Apps reach a core package only through its index.ts, so code can move inside core without breaking them.
// The `#packages/…` form (package.json "imports") is escaped: a leading # starts a comment in these patterns.
const CORE_FRONT_DOOR = {
  group: ["**/packages/core/*/*", "!**/packages/core/*/index.js", "\\#packages/core/*/*", "!\\#packages/core/*/index.js"],
  message: "Import core packages through their index.js (e.g. packages/core/controller/index.js). If a name is missing there, export it from that index.",
};
// Inside the access controller only ledger.ts reads and writes proposal records (#102); every other part
// takes a ProposalLedger. wiring.ts only hands the store to the ledger.
const ONLY_LEDGER_STORE = {
  group: ["**/proposal-store.js"],
  importNames: ["MemoryProposalStore", "ProposalStore"],
  message: "Only ledger.ts reads and writes proposal records. Take a ProposalLedger instead of the store.",
};

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/.venv/**", ".ethps-local/**"] }, // .venv: Python virtualenvs bundle third-party JS; .ethps-local: local data (the ./ethps browser profile holds MetaMask)
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["packages/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [NO_TEST_HELPERS] }] },
  },
  {
    files: ["packages/core/controller/**/*.ts"],
    ignores: ["packages/core/controller/{ledger,wiring,types,index,proposal-store}.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [NO_TEST_HELPERS, ONLY_LEDGER_STORE] }] },
  },
  {
    files: ["apps/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", { patterns: [NO_TEST_HELPERS, CORE_FRONT_DOOR] }] },
  },
  { files: ["apps/web/**/*.{ts,tsx}", "tests/apps/web/**/*.{ts,tsx}"], ...reactHooks.configs.flat.recommended },
  {
    // The security test's probe runs as a browser extension's script in the page (tools/security/extension-probe).
    files: ["tools/security/extension-probe/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: Object.fromEntries(
        ["window", "document", "console", "crypto", "indexedDB", "setTimeout", "TextDecoder", "Headers", "Request"].map((name) => [name, "readonly"]),
      ),
    },
  },
);
