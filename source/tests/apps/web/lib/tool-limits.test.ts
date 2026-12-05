import { describe, expect, it } from "vitest";
import { loadSettings } from "../../../../packages/shared/config/settings.mjs";
import { TOOL_LIMITS } from "@/lib/config";

describe("TOOL_LIMITS", () => {
  it("comes from ethps.toml [agent]", () => {
    const settings = loadSettings({ ignoreLocal: true, env: {} });
    expect(TOOL_LIMITS).toEqual({
      maxToolRounds: settings["agent.max_tool_rounds"],
      maxToolCallsPerRound: settings["agent.max_tool_calls_per_round"],
    });
    expect(TOOL_LIMITS).toEqual({ maxToolRounds: 4, maxToolCallsPerRound: 10 });
  });
});
