import type { UserConfig } from "vitest/config";

/** The intent cases with a real judge model (real-judge.run.ts). Needs a running chat server; see that file. */
export default {
  test: { environment: "node", include: ["../tests/_support/intent/real-judge.run.ts"], testTimeout: 6 * 60 * 60 * 1000 },
} satisfies UserConfig;
