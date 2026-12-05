import type { UserConfig } from "vitest/config";

/**
 * `pnpm eval:intent` (in source/): runs only the report writer (it is not a *.test.ts file, so `pnpm test` skips it).
 * A plain object with a type-only import: Vitest loads this file with Node, which finds no node_modules above tests/.
 */
export default {
  test: { environment: "node", include: ["../tests/_support/intent/report.run.ts"] },
} satisfies UserConfig;
