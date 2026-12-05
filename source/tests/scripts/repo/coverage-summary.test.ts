import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { folderOf, summarize } from "../../../scripts/repo/coverage-summary.mjs";

const lines = (total: number, covered: number) => ({ lines: { total, covered, pct: 0 } });

describe("coverage summary", () => {
  it("groups files by their first two folders", () => {
    expect(folderOf("packages/core/controller/access-controller.ts")).toBe("packages/core");
    expect(folderOf("apps/demo-web/chat.ts")).toBe("apps/demo-web");
    expect(folderOf("scripts/repo/only-pnpm.mjs")).toBe("scripts/repo");
    expect(folderOf("scripts/setup-env.mjs")).toBe("scripts");
  });

  it("adds up lines per folder and counts files no test ran", () => {
    const table = summarize(
      {
        total: lines(300, 150),
        "/repo/apps/demo-web/chat.ts": lines(200, 0),
        "/repo/apps/demo-web/chat-loop.ts": lines(50, 50),
        "/repo/packages/core/a.ts": lines(50, 50),
      },
      "/repo",
    );
    expect(table).toContain("| apps/demo-web | 2 | 1 | 250 | 20.0% |");
    expect(table).toContain("| packages/core | 1 | 0 | 50 | 100.0% |");
    expect(table).toContain("| **Total** | | | **300** | **50.0%** |");
  });
});
