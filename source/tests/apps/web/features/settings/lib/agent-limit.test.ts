import { describe, expect, it } from "vitest";
import { AGENT_LIMIT_KEY, formatLimit, loadAgentLimit, parseLimitInput, saveAgentLimit } from "@/features/settings/lib/agent-limit";
import type { KeyValueStorage } from "@/lib/utils";

const ETH = 10n ** 18n;
const CEILING = 100n * ETH;

function memory(initial: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe("parseLimitInput", () => {
  it("accepts a positive ETH amount up to the ceiling", () => {
    expect(parseLimitInput(" 0.5 ", CEILING)).toEqual({ ok: true, wei: ETH / 2n });
    expect(parseLimitInput("100", CEILING)).toEqual({ ok: true, wei: CEILING });
  });

  it("refuses zero, above the ceiling, too many decimals and anything that is not a plain number", () => {
    for (const bad of ["0", "0.0", "100.000000000000000001", "1.0000000000000000001", "", "-1", "1e3", "0x10", "1,5", ".5", "abc"]) {
      expect(parseLimitInput(bad, CEILING).ok).toBe(false);
    }
  });
});

describe("loadAgentLimit / saveAgentLimit", () => {
  it("saves one limit per network and reads it back", () => {
    const storage = memory();
    expect(saveAgentLimit(storage, "sepolia", 2n * ETH)).toBe(true);
    expect(saveAgentLimit(storage, "anvil", ETH / 10n)).toBe(true);
    expect(loadAgentLimit(storage, "sepolia", ETH, CEILING)).toBe(2n * ETH);
    expect(loadAgentLimit(storage, "anvil", ETH, CEILING)).toBe(ETH / 10n);
    expect(loadAgentLimit(storage, "mainnet", ETH, CEILING)).toBe(ETH);
  });

  it("falls back to the default for edited or broken storage", () => {
    for (const raw of ["not json", "[]", '{"sepolia": 5}', '{"sepolia": "0"}', '{"sepolia": "-1"}', '{"sepolia": "1e18"}', `{"sepolia": "${(CEILING + 1n).toString()}"}`]) {
      expect(loadAgentLimit(memory({ [AGENT_LIMIT_KEY]: raw }), "sepolia", ETH, CEILING)).toBe(ETH);
    }
  });

  it("works without storage: nothing is kept and the default applies", () => {
    expect(saveAgentLimit(null, "sepolia", 2n * ETH)).toBe(false);
    expect(loadAgentLimit(null, "sepolia", ETH, CEILING)).toBe(ETH);
    const throwing: KeyValueStorage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined };
    expect(saveAgentLimit(throwing, "sepolia", 2n * ETH)).toBe(false);
    expect(loadAgentLimit(throwing, "sepolia", ETH, CEILING)).toBe(ETH);
  });
});

describe("formatLimit", () => {
  it("shows the limit as the user would type it", () => {
    expect(formatLimit(ETH)).toBe("1");
    expect(formatLimit(ETH / 4n)).toBe("0.25");
  });
});
