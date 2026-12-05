import { fileURLToPath } from "node:url";
import { configDefaults, coverageConfigDefaults, defineConfig } from "vitest/config";
import { loadSettings, pageSettings } from "./packages/shared/config/settings.mjs";

// Tests use the committed ethps.toml only: never a developer's ethps.local.toml or environment, so they
// give the same results on every machine and in CI (the Python tests do the same in conftest.py).
process.env.ETHPS_IGNORE_LOCAL_SETTINGS = "1";
const page = pageSettings(loadSettings({ env: {}, ignoreLocal: true }));

export default defineConfig({
  define: { __ETHPS_SETTINGS__: JSON.stringify(page) },
  // No .env: page code under test must never get a developer's tokens and reach a real chat server or reader.
  envDir: false,
  // apps/web: JSX and its `@/…` imports.
  esbuild: { jsx: "automatic" },
  resolve: { alias: [{ find: /^@\//, replacement: fileURLToPath(new URL("./apps/web/src/", import.meta.url)) }] },
  test: {
    environment: "node",
    // 15 s per test, not Vitest's 5 s (#489). A full run keeps every core busy (more so with coverage and the Anvil
    // tests), and the page's component tests, 0.5-3 s each alone, then went past 5 s at random. Some also wait on the
    // page's real polling (findBy… with its own 4 s timeout, twice). A test that really hangs still fails.
    testTimeout: 15_000,
    // ../tests: the evals and audit tests in the test category folders (tests/<category>/, #432).
    include: ["**/*.test.ts", "**/*.test.tsx", "../tests/**/*.test.ts", "../tests/**/*.test.tsx"],
    exclude: [...configDefaults.exclude, "../tests/attack_framework/**"],
    coverage: {
      reporter: ["text", "json-summary"],
      // ../tests holds benchmark scripts and their harnesses, not product code (the Python CI leaves
      // tests/_support/python out of coverage too), so its files do not count toward the minimum.
      exclude: [...coverageConfigDefaults.exclude, "../tests/**"],
      // Minimum coverage (#106): `pnpm test:coverage` fails below it. Set just under the numbers measured on
      // dev without Anvil (lines 81.3%, branches 88.6%, functions 81.8%); CI runs the chain tests too, so it
      // is higher there. Raise these when coverage goes up, never lower them to make a change pass.
      thresholds: { lines: 80, statements: 80, functions: 80, branches: 87 },
    },
  },
});
