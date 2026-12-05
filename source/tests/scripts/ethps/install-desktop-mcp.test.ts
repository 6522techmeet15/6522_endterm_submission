import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { configCandidates, pickConfig, serverEntry, stableNode, stablePath, withServer } from "../../../scripts/ethps/install-desktop-mcp.ts";

const entry = serverEntry("/usr/local/bin/node", "/home/me/repo/apps/mcp/server.ts", "/usr/bin:/home/me/.foundry/bin");

describe("withServer", () => {
  it("adds the wallet server and keeps the app's own settings and other servers", () => {
    const before = { preferences: { theme: "dark" }, mcpServers: { other: { command: "x" } } };
    expect(withServer(before, entry)).toEqual({ preferences: { theme: "dark" }, mcpServers: { other: { command: "x" }, ethps: entry } });
    expect(before.mcpServers).toEqual({ other: { command: "x" } }); // the input is not changed
  });

  it("updates an existing entry and removes only ours", () => {
    const before = { mcpServers: { ethps: { command: "old" }, other: { command: "x" } } };
    expect(withServer(before, entry).mcpServers).toEqual({ ethps: entry, other: { command: "x" } });
    expect(withServer(before, null)).toEqual({ mcpServers: { other: { command: "x" } } });
  });

  it("refuses a file that is not a JSON object", () => {
    expect(() => withServer([], entry)).toThrow();
    expect(() => withServer(null, entry)).toThrow();
  });

  it("starts the server with this Node, type stripping and the given PATH", () => {
    expect(entry).toEqual({ command: "/usr/local/bin/node", args: ["--experimental-strip-types", "/home/me/repo/apps/mcp/server.ts"], env: { PATH: "/usr/bin:/home/me/.foundry/bin" } });
  });
});

describe("finding Claude Desktop's config", () => {
  it("prefers the Microsoft Store's new data folder, then older Store builds, then the documented place", () => {
    const home = mkdtempSync(join(tmpdir(), "ethps-desktop-"));
    const local = join(home, "Local");
    const roaming = join(home, "Roaming");
    mkdirSync(join(local, "Claude-Data", "claude_pzs8sxrjxfjjc"), { recursive: true });
    mkdirSync(join(local, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude"), { recursive: true });
    const candidates = configCandidates("win32", { LOCALAPPDATA: local, APPDATA: roaming }, home);
    expect(candidates).toEqual([
      join(local, "Claude-Data", "claude_pzs8sxrjxfjjc", "claude_desktop_config.json"),
      join(local, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"),
      join(roaming, "Claude", "claude_desktop_config.json"),
    ]);
    // No file yet anywhere: the first folder that exists.
    expect(pickConfig(candidates)).toBe(candidates[0]);
    // A file that exists wins over an empty folder earlier in the list.
    mkdirSync(join(roaming, "Claude"), { recursive: true });
    writeFileSync(candidates[2]!, "{}");
    expect(pickConfig(candidates)).toBe(candidates[2]);
  });

  it("uses the documented place on macOS, and nothing when Claude Desktop never ran", () => {
    expect(configCandidates("darwin", {}, "/Users/me")).toEqual([join("/Users/me", "Library", "Application Support", "Claude", "claude_desktop_config.json")]);
    expect(pickConfig([join(tmpdir(), "no-such-folder-ethps", "claude_desktop_config.json")])).toBeNull();
  });

  it("follows XDG_CONFIG_HOME on Linux", () => {
    expect(configCandidates("linux", { XDG_CONFIG_HOME: "/cfg" }, "/home/me")).toEqual([join("/cfg", "Claude", "claude_desktop_config.json")]);
    expect(configCandidates("linux", {}, "/home/me")).toEqual([join("/home/me", ".config", "Claude", "claude_desktop_config.json")]);
  });
});

describe("a Node path that survives a Homebrew upgrade", () => {
  const cellar = "/opt/homebrew/Cellar/node/26.13.1_2/bin/node";

  it("names a Homebrew Node by its opt link when that link is the same Node", () => {
    expect(stableNode(cellar, () => true)).toBe("/opt/homebrew/opt/node/bin/node");
    expect(stableNode("/usr/local/Cellar/node@22/22.14.0/bin/node", () => true)).toBe("/usr/local/opt/node@22/bin/node");
  });

  it("keeps the path when the opt link is missing or another Node, and for any other Node", () => {
    expect(stableNode(cellar, () => false)).toBe(cellar);
    expect(stableNode("/Users/me/.nvm/versions/node/v22.14.0/bin/node", () => true)).toBe("/Users/me/.nvm/versions/node/v22.14.0/bin/node");
  });

  it("swaps the versioned folder in PATH for the opt link's, once", () => {
    const opt = "/opt/homebrew/opt/node/bin/node";
    const path = ["/opt/homebrew/Cellar/node/26.13.1_2/bin", "/usr/bin", "/opt/homebrew/opt/node/bin"].join(delimiter);
    expect(stablePath(path, cellar, opt)).toBe(["/opt/homebrew/opt/node/bin", "/usr/bin"].join(delimiter));
    expect(stablePath(path, cellar, cellar)).toBe(path);
  });
});
