import { describe, expect, it } from "vitest";
import { bridgeStatusText, MCP_CLIENT_KEY, MCP_TOKEN_KEY, mcpClientTitle, takeMcpClient, takeMcpToken } from "@/features/mcp-bridge/lib/mcp-bridge";
import type { KeyValueStorage } from "@/lib/utils";

const TOKEN = "0123456789abcdef".repeat(4); // gitleaks:allow (fake token)

function memoryStorage(): KeyValueStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

describe("takeMcpToken", () => {
  it("takes the token from the address and keeps it for reloads of this tab", () => {
    const storage = memoryStorage();
    expect(takeMcpToken(`#mcp=${TOKEN}`, storage)).toBe(TOKEN);
    expect(storage.data.get(MCP_TOKEN_KEY)).toBe(TOKEN);
    expect(takeMcpToken("", storage)).toBe(TOKEN);
  });

  it("is the normal chat page without a token", () => {
    expect(takeMcpToken("", memoryStorage())).toBeNull();
    expect(takeMcpToken("#settings", null)).toBeNull();
  });

  it("ignores a token of the wrong form, in the address or in storage", () => {
    const storage = memoryStorage();
    expect(takeMcpToken(`#mcp=${TOKEN.slice(1)}`, storage)).toBeNull();
    expect(takeMcpToken(`#mcp=${TOKEN.toUpperCase()}`, storage)).toBeNull();
    storage.setItem(MCP_TOKEN_KEY, "not a token");
    expect(takeMcpToken("", storage)).toBeNull();
  });

  it("still works for this load when storage is blocked", () => {
    const blocked: KeyValueStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => undefined,
    };
    expect(takeMcpToken(`#mcp=${TOKEN}`, blocked)).toBe(TOKEN);
    expect(takeMcpToken("", blocked)).toBeNull();
  });
});

describe("takeMcpClient and the page's wording", () => {
  it("reads the client from the address and keeps it for reloads", () => {
    const storage = memoryStorage();
    expect(takeMcpClient(`#mcp=${TOKEN}&client=codex`, storage)).toBe("codex");
    expect(takeMcpClient("", storage)).toBe("codex");
    expect(storage.data.get(MCP_CLIENT_KEY)).toBe("codex");
  });

  it("never puts other text from the address on the page", () => {
    expect(takeMcpClient(`#mcp=${TOKEN}&client=<img src=x>`, memoryStorage())).toBe("other");
    expect(takeMcpClient(`#mcp=${TOKEN}&client=codexx`, memoryStorage())).toBe("other");
    expect(takeMcpClient(`#mcp=${TOKEN}`, null)).toBe("other");
  });

  it("names the program the user chats in", () => {
    expect(bridgeStatusText("connected", "codex")).toBe("Connected to Codex. Ask Codex there; payments it prepares appear here for you to approve.");
    expect(bridgeStatusText("stale", "claude")).toContain("earlier session of Claude Code");
    expect(bridgeStatusText("stale", "claude_desktop")).toContain("earlier session of the Claude app");
    for (const status of ["connected", "replaced", "stale", "unreachable"] as const) {
      expect(bridgeStatusText(status, "codex")).not.toContain("Claude");
      expect(bridgeStatusText(status, "other")).not.toMatch(/Claude|Codex/);
    }
    expect(mcpClientTitle("other")).toBe("Your AI assistant");
    expect(mcpClientTitle("claude_desktop")).toBe("The Claude app");
    expect(takeMcpClient(`#mcp=${TOKEN}&client=claude_desktop`, null)).toBe("claude_desktop");
  });
});
