/* global process */
/**
 * Where Claude Desktop keeps claude_desktop_config.json. Shared by install-desktop-mcp.ts (which writes our
 * entry) and components.mjs (which checks and removes it), so both read the same file (#466).
 *
 * On Windows, Claude Desktop from claude.ai/download installs as an MSIX package, like the Microsoft Store
 * build. Windows then keeps its "%APPDATA%\Claude" in the package's own folder, so that folder is looked
 * at first. Imports only Node: install-desktop-mcp.ts runs with type stripping and no packages.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const FILE = "claude_desktop_config.json";

function subdirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Where Claude Desktop may keep its config on this computer, most likely first.
 * @param {string} platform  process.platform
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} home
 * @returns {string[]}
 */
export function configCandidates(platform, env, home) {
  if (platform === "darwin") return [join(home, "Library", "Application Support", "Claude", FILE)];
  if (platform !== "win32") return [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude", FILE)];
  const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const roaming = env.APPDATA ?? join(home, "AppData", "Roaming");
  return [
    // MSIX builds (claude.ai/download and the Microsoft Store) from late 2026 (not documented; seen on 6.6395).
    ...subdirs(join(local, "Claude-Data"))
      .filter((n) => n.toLowerCase().startsWith("claude_"))
      .map((n) => join(local, "Claude-Data", n, FILE)),
    // Older MSIX builds.
    ...subdirs(join(local, "Packages"))
      .filter((n) => n.startsWith("Claude_"))
      .map((n) => join(local, "Packages", n, "LocalCache", "Roaming", "Claude", FILE)),
    // The old installer (and the documented place).
    join(roaming, "Claude", FILE),
  ];
}

/**
 * The first candidate that exists; else the first whose folder exists (Claude Desktop ran, no file yet).
 * @param {readonly string[]} candidates
 * @returns {string | null}
 */
export function pickConfig(candidates) {
  return candidates.find((c) => existsSync(c)) ?? candidates.find((c) => existsSync(dirname(c))) ?? null;
}

/** The same file, or null when either cannot be read. */
function sameFile(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * A path to `execPath` that survives a Homebrew upgrade. Homebrew runs Node from a folder named after its
 * version (/opt/homebrew/Cellar/node/26.13.1_2/bin/node) and deletes that folder when it upgrades Node,
 * which would stop Claude Desktop from starting the wallet server. Its "opt" link for the same formula
 * (/opt/homebrew/opt/node/bin/node) moves to the new version instead. Any other Node is returned as it is.
 * @param {string} execPath
 * @param {(a: string, b: string) => boolean} [same]  tests pass their own
 * @returns {string}
 */
export function stableNode(execPath, same = sameFile) {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!m) return execPath;
  const linked = `${m[1]}/opt/${m[2]}/bin/node`;
  return same(linked, execPath) ? linked : execPath;
}

/**
 * `path` with the folder of `execPath` replaced by the folder of `node` (from stableNode), so the PATH the
 * server gets does not name the versioned folder either.
 * @param {string} path
 * @param {string} execPath
 * @param {string} node
 * @returns {string}
 */
export function stablePath(path, execPath, node) {
  if (node === execPath) return path;
  const from = dirname(execPath);
  const to = dirname(node);
  return path
    .split(delimiter)
    .map((d) => (d === from ? to : d))
    .filter((d, i, all) => all.indexOf(d) === i)
    .join(delimiter);
}

/** This computer's Claude Desktop config file, or null when Claude Desktop has never run here. */
export function claudeDesktopConfig() {
  return pickConfig(configCandidates(process.platform, process.env, homedir()));
}
