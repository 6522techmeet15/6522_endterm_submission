import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopEntry,
  macInfoPlist,
  macLauncher,
  removeShortcuts,
  shortcutsCurrent,
  shortcutStatus,
  unsafePath,
  windowsVbs,
  writeShortcuts,
} from "../../../scripts/ethps/shortcuts.mjs";
import { openFromIcon } from "../../../scripts/ethps/start.mjs";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "ethps-icon-"));
  dirs.push(d);
  return d;
};

describe("the ETHPS icon's files (#165)", () => {
  const paths = { node: "/opt/node/bin/node", cli: "/home/u/ethps/app/0.1.0-abc/scripts/ethps/cli.mjs", icon: "/home/u/ethps/app/0.1.0-abc/scripts/ethps/assets/ethps.png" };

  it("Linux: a desktop entry that runs `cli.mjs open` with this Node, without a terminal", () => {
    const entry = desktopEntry(paths);
    expect(entry).toContain(`Exec="/opt/node/bin/node" "${paths.cli}" open`);
    expect(entry).toContain(`Icon=${paths.icon}`);
    expect(entry).toContain("Terminal=false");
    expect(entry.startsWith("[Desktop Entry]\nType=Application\n")).toBe(true);
  });

  it("macOS: an app bundle whose script runs the same command", () => {
    expect(macLauncher(paths)).toBe(`#!/bin/sh\nexec '/opt/node/bin/node' '${paths.cli}' open\n`);
    expect(macInfoPlist()).toContain("<key>CFBundleExecutable</key><string>ETHPS</string>");
  });

  it("Windows: a script that runs it with the window hidden, quoting paths with spaces", () => {
    const vbs = windowsVbs({ node: "C:\\Program Files\\nodejs\\node.exe", cli: "C:\\Users\\a b\\ethps\\cli.mjs" });
    expect(vbs).toBe('CreateObject("WScript.Shell").Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\Users\\a b\\ethps\\cli.mjs"" open", 0, False\r\n');
  });

  it("refuses paths that would break a shortcut's quoting", () => {
    expect(unsafePath(["/home/u/ethps"], "linux")).toBeNull();
    expect(unsafePath(["/home/u/my $HOME"], "linux")).toMatch(/quote, \$, % or backslash/);
    expect(unsafePath(["/home/u/it's"], "darwin")).not.toBeNull();
    expect(unsafePath(["C:\\Users\\a b\\ethps"], "win32")).toBeNull(); // backslashes are Windows paths
    expect(unsafePath(['C:\\Users\\a"b'], "win32")).not.toBeNull();
  });
});

describe.skipIf(process.platform !== "linux")("the ETHPS icon on Linux (#165)", () => {
  it("writes the app-menu entry and a trusted desktop copy, sees which copy they start, and removes them", async () => {
    const data = temp();
    const desktop = temp();
    vi.stubEnv("XDG_DATA_HOME", data);
    vi.stubEnv("XDG_DESKTOP_DIR", desktop);
    const app = join(temp(), "app");
    mkdirSync(join(app, "scripts", "ethps"), { recursive: true });

    expect(shortcutStatus()).toEqual({ present: false, cli: null });
    const result = await writeShortcuts({ appDir: app, node: "/usr/bin/node" });
    expect(result).toEqual({ ok: true, paths: [join(data, "applications", "ethps.desktop"), join(desktop, "ethps.desktop")] });
    for (const p of result.paths) {
      expect(readFileSync(p, "utf8")).toContain(`"${join(app, "scripts", "ethps", "cli.mjs")}" open`);
      expect(statSync(p).mode & 0o111).not.toBe(0);
    }
    expect(shortcutsCurrent(app)).toBe(true);
    expect(shortcutsCurrent(join(temp(), "another-copy"))).toBe(false);

    expect(removeShortcuts()).toEqual(result.paths);
    expect(shortcutStatus().present).toBe(false);
    expect(removeShortcuts()).toEqual([]);
  });

  it("refuses to write a shortcut for an unsafe path", async () => {
    vi.stubEnv("XDG_DATA_HOME", temp());
    vi.stubEnv("XDG_DESKTOP_DIR", temp());
    expect((await writeShortcuts({ appDir: "/tmp/a$b", node: "/usr/bin/node" })).ok).toBe(false);
  });
});

describe("ethps open, what the icon runs (#165)", () => {
  it("without a setup, says so in a dialog", async () => {
    const said: [string, string | undefined][] = [];
    expect(await openFromIcon(null, { notify: (t: string, k?: string) => said.push([t, k]), open: () => true, running: async () => null })).toBe(1);
    expect(said).toEqual([[expect.stringMatching(/not set up on this computer yet/), "error"]]);
  });

  it("with only MCP clients, says where ETHPS runs instead of starting anything", async () => {
    const said: string[] = [];
    const profile = { version: 1, uses: ["claude"], network: "sepolia" };
    expect(await openFromIcon(profile, { notify: (t: string) => said.push(t), open: () => true, running: async () => null })).toBe(0);
    expect(said).toEqual(["Nothing to open: ETHPS runs inside Claude Code. Ask it about your wallet there."]);
  });
});

describe("ethps open when ETHPS already runs (#165)", () => {
  it("only opens the page", async () => {
    const opened: string[] = [];
    const running = async () => ({ url: "http://localhost:5173" });
    expect(await openFromIcon(null, { notify: () => {}, open: (u: string) => (opened.push(u), true), running, env: {} })).toBe(0);
    expect(opened).toEqual(["http://localhost:5173"]);
  });

  it("opens the private window instead when Tor is set up", async () => {
    const shown: string[] = [];
    const running = async () => ({ url: "http://localhost:5180" }); // a fallback port: the window gets this one
    const show = async (u: string) => (shown.push(u), true);
    expect(await openFromIcon(null, { notify: () => {}, open: () => true, running, show })).toBe(0);
    expect(shown).toEqual(["http://localhost:5180"]);
  });
});
