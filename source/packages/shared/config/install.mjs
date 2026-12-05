/* global process, URL */
// The installed copy of ETHPS (issue #67): where user data lives, and the check that the code about to run
// is the code that was installed.
//
// `ethps install` copies the app to a version folder outside the repository (~/.local/share/ethps/app/<id>/,
// %LOCALAPPDATA%\ethps\app\<id>\ on Windows), with the files read-only, and writes an install marker there
// (packages/contracts/install/layout.json "marker") holding the sha256 of every file and the data folder.
// The MCP server and `ethps start` compare the files against it before running, so an AI assistant that
// edits the checks by accident (to get a blocked payment through) stops ETHPS instead of changing it.
// A clone has no marker: it keeps its data in the clone and is never checked.
//
// Plain JavaScript with Node imports only, so the MCP server, the settings loader and `ethps` (before the
// packages are installed) can all use it. The Python servers find the data folder the same way
// (packages/agent/agent_core/settings.py); both suites run packages/contracts/install/cases.json.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Names and folders shared with the Python side and the installer. */
export const LAYOUT = JSON.parse(readFileSync(new URL("../../contracts/install/layout.json", import.meta.url), "utf8"));

/** The folder this copy of the code runs from: a clone, or an installed version folder. */
export const CODE_ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));

/** The install marker of the code in `root`, or null (a clone, or a marker that cannot be read). */
export function readMarker(root = CODE_ROOT) {
  try {
    const marker = JSON.parse(readFileSync(join(root, LAYOUT.marker), "utf8"));
    return typeof marker === "object" && marker !== null && !Array.isArray(marker) ? marker : null;
  } catch {
    return null;
  }
}

/**
 * Where user data (.env, ethps.local.toml, .ethps-local/, general.db, .anvil/) lives for the code in
 * `root`: ETHPS_DATA_DIR when set, else the folder the install marker names (an installed copy), else
 * `root` itself (a clone). A download (a release folder, #163) has a marker without a data folder: its
 * data goes where the copy it installs will keep it, <ETHPS home>/data.
 */
export function dataDir(root = CODE_ROOT, env = process.env) {
  const fromEnv = env[LAYOUT.dataDirEnv];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv;
  const marker = readMarker(root);
  if (!marker) return root;
  return typeof marker.data === "string" && isAbsolute(marker.data) ? marker.data : join(ethpsHome(env), LAYOUT.dataFolder);
}

/** The user data folder of this copy of the code. */
export const DATA_DIR = dataDir();

/**
 * ETHPS's own folder: installed versions, the default data folder, the Claude Code plugin and the Node
 * that ./ethps downloads. ETHPS_HOME when set (tests), else ~/.local/share/ethps (%LOCALAPPDATA%\ethps).
 */
export function ethpsHome(env = process.env, platform = process.platform, home = homedir()) {
  const fromEnv = env[LAYOUT.homeEnv];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv;
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), LAYOUT.homeFolder);
  return join(home, ".local", "share", LAYOUT.homeFolder);
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** { [relative path]: sha256 } for these files of `root`. Paths use "/" on every system. */
export function fileHashes(root, files) {
  return Object.fromEntries([...files].sort().map((file) => [file, sha256File(join(root, ...file.split("/")))]));
}

/**
 * Compares the code in `root` with its install marker. A clone (no marker) is not checked.
 * Returns { installed, problems: [{ file, problem: "changed" | "missing" }] }.
 */
export function checkInstall(root = CODE_ROOT) {
  const marker = readMarker(root);
  if (!marker) {
    // A marker that is there but unreadable was damaged: that is not a clone.
    return existsSync(join(root, LAYOUT.marker)) ? { installed: true, problems: [{ file: LAYOUT.marker, problem: "changed" }] } : { installed: false, problems: [] };
  }
  const files = marker.files;
  if (typeof files !== "object" || files === null || Object.keys(files).length === 0) {
    return { installed: true, problems: [{ file: LAYOUT.marker, problem: "changed" }] };
  }
  const problems = [];
  for (const [file, expected] of Object.entries(files)) {
    const path = join(root, ...file.split("/"));
    if (!existsSync(path)) problems.push({ file, problem: "missing" });
    else if (sha256File(path) !== expected) problems.push({ file, problem: "changed" });
  }
  return { installed: true, problems };
}

/** What to tell the user when the installed files were changed. Names up to five of them. */
export function installProblemMessage(problems, root = CODE_ROOT) {
  const shown = problems.slice(0, 5).map((p) => `${p.file} (${p.problem})`);
  const more = problems.length > shown.length ? ` and ${problems.length - shown.length} more` : "";
  return (
    `ETHPS did not start because files of its installed copy in ${root} were changed: ${shown.join(", ")}${more}. ` +
    "It runs only the files it was installed with, so an edit (for example by an AI assistant) cannot change its checks. " +
    "Install it again to restore them: run ./ethps install in your clone (Windows: ethps install), or run Install ETHPS from the download again."
  );
}

/** `path` as a Claude Code permission rule path: "//" + the absolute path with "/" ("C:\x" becomes "//c/x"). */
export function claudeRulePath(path) {
  const posix = path.replace(/\\/g, "/");
  const drive = posix.match(/^([A-Za-z]):\/(.*)$/);
  return drive ? `//${drive[1].toLowerCase()}/${drive[2]}` : `/${posix}`;
}
