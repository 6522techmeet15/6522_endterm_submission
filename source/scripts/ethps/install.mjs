/**
 * `ethps install` (#67): copies the app to a version folder outside the repository, with the files
 * read-only, so an AI assistant working in the clone cannot change the code that checks it by accident.
 * MCP clients (Claude Code, Codex, Claude Desktop) are registered to run that copy.
 *
 *   <ETHPS home>/                    ~/.local/share/ethps, %LOCALAPPDATA%\ethps on Windows (install.mjs ethpsHome)
 *     app/<version>-<hash>/          the code, read-only, with ethps-install.json (the sha256 of every file)
 *     current.json                   which version folder is in use, and the one before it
 *     claude-plugin/                 the Claude Code plugin that starts the current version's MCP server
 *     data/                          user data of an install made from a download (a clone keeps its own)
 *
 * The version folder is named after the files' hashes, so installing the same files again reuses it.
 * The copy keeps the version before it for rollback and removes older ones. Its packages (node_modules,
 * Python .venv folders) stay writable: they are not ETHPS's code, and the tools that run them write caches.
 *
 * No dependencies: Node 22 or later.
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { checkInstall, claudeRulePath, fileHashes, LAYOUT, readMarker } from "../../packages/shared/config/install.mjs";
import { capture, IS_WINDOWS } from "./system.mjs";

/** The tracked files of a clone (as they are on disk), or the files an installed copy was installed with. */
export function sourceFiles(root) {
  const marker = readMarker(root);
  if (marker?.files) return Object.keys(marker.files);
  const listed = capture("git", ["ls-files", "-z"], { cwd: root });
  if (!listed.ok) return null;
  // A file deleted in the working tree but not yet in git is left out, as it would be after a commit.
  return listed.stdout
    .split("\0")
    .filter(Boolean)
    .filter((file) => {
      try {
        return lstatSync(join(root, ...file.split("/"))).isFile();
      } catch {
        return false;
      }
    });
}

/** An installed copy: its marker names its data folder (installCopy writes it). */
export const isInstalledCopy = (root) => typeof readMarker(root)?.data === "string";

/** An unpacked release that is not installed yet: a marker without a data folder (scripts/release/stage.mjs). */
export const isDownload = (root) => readMarker(root) !== null && !isInstalledCopy(root);

/**
 * Commands that load the JavaScript packages (the settings loader needs smol-toml). A download has none: setup
 * installs them only into the installed copy (#330), so a download hands these to that copy.
 */
export const INSTALLED_COPY_COMMANDS = new Set(["start", "stop", "status", "open", "model", "network", "zkapi", "browser"]);

/**
 * Where `command` must run when started from `root`: null to run it here, the installed copy's folder for a
 * download without packages, or "none" when no installed copy is there yet (setup was not run).
 */
export function commandTarget(command, root, home) {
  if (!INSTALLED_COPY_COMMANDS.has(command) || !isDownload(root) || existsSync(join(root, "node_modules"))) return null;
  const current = currentInstall(home);
  return current && existsSync(current.path) ? current.path : "none";
}

/** "<package version>-<12 hex of the files' hashes>": the same files always give the same folder. */
export function installId(version, hashes) {
  return `${version}-${createHash("sha256").update(JSON.stringify(hashes)).digest("hex").slice(0, 12)}`;
}

export const appDir = (home) => join(home, LAYOUT.appFolder);
export const pluginDir = (home) => join(home, LAYOUT.pluginFolder);

/** The version in use, from current.json: { id, path, previous? }, or null. */
export function currentInstall(home) {
  try {
    const current = JSON.parse(readFileSync(join(home, LAYOUT.currentFile), "utf8"));
    return typeof current?.id === "string" && typeof current?.path === "string" ? current : null;
  } catch {
    return null;
  }
}

/** Copies `files` (paths with "/") from `from` to `to`, keeping only the executable bit of their modes. */
export function copyFiles(from, to, files) {
  for (const file of files) {
    const source = join(from, ...file.split("/"));
    const target = join(to, ...file.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    // Keeps the executable bit (./ethps, scripts), drops the rest.
    chmodSync(target, statSync(source).mode & 0o755);
  }
}

/** Walks `root` depth-first, calling `visit(path, isDir)` on each entry after its contents. Skips symlinks. */
function walk(root, skip, visit) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (skip(entry.name)) continue;
      walk(path, skip, visit);
      visit(path, true);
    } else visit(path, false);
  }
}

/** Removes write permission from every file and folder of the copy, except its package folders. */
export function makeReadOnly(root) {
  const writable = new Set(LAYOUT.writableFolders);
  const lock = (path) => chmodSync(path, statSync(path).mode & 0o555);
  walk(root, (name) => writable.has(name), lock);
  lock(root);
}

/** Gives the owner write permission back everywhere under `root`, so it can be removed. */
export function makeWritable(root) {
  if (!existsSync(root)) return;
  const unlock = (path) => chmodSync(path, statSync(path).mode | 0o200);
  unlock(root);
  // Folders first, so their contents can be listed and changed.
  const open = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      unlock(path);
      if (entry.isDirectory()) open(path);
    }
  };
  open(root);
}

export function removeCopy(path) {
  makeWritable(path);
  rmSync(path, { recursive: true, force: true });
}

/**
 * removeCopy without blocking, for the uninstall: its page keeps answering meanwhile, and it is several
 * times faster on Windows (#342: two installed copies, 108,000 files, took over 20 minutes one at a time).
 * Windows needs no makeWritable first, since rm clears a file's read-only flag itself; elsewhere the
 * folders need their write permission back for what is in them to be deleted.
 */
export async function removeCopyAsync(path) {
  if (!existsSync(path)) return;
  if (!IS_WINDOWS) makeWritable(path);
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Installs the files of `from` (a clone, or an installed copy or download being upgraded from) as a
 * read-only version folder under `home`. `data` is the user data folder the copy will use. `deps(path)`
 * installs its packages and resolves to true when that worked. Resolves to
 * { ok: true, id, path, reused } or { ok: false, message }.
 */
export async function installCopy({ from, home, data, deps, version, commit = "", ready = () => true }) {
  // A download or an installed copy: its files must still be the ones its manifest lists (#163).
  const source = readMarker(from);
  if (source) {
    const { problems } = checkInstall(from);
    if (problems.length) {
      const shown = problems.slice(0, 5).map((p) => `${p.file} (${p.problem})`).join(", ");
      return {
        ok: false,
        message: `Nothing was installed: files in ${from} do not match its manifest: ${shown}${problems.length > 5 ? ` and ${problems.length - 5} more` : ""}. Download ETHPS again from the repository's Releases page, unpack it, then run ./ethps install in the new folder.`,
      };
    }
    version = source.version ?? version;
    commit = source.commit ?? commit;
  }
  const files = sourceFiles(from);
  if (!files?.length) return { ok: false, message: `No files to install were found in ${from}: it is neither a git clone of ETHPS nor an installed copy. Run ./ethps install in your clone or in the unpacked download.` };
  const hashes = fileHashes(from, files);
  const id = installId(version, hashes);
  const target = join(appDir(home), id);
  const before = currentInstall(home);

  // Run inside the installed copy itself: never remove the folder being copied from.
  const self = resolve(from) === resolve(target);
  const reused = self || (existsSync(target) && readMarker(target)?.id === id && readMarker(target)?.data === resolve(data) && checkInstall(target).problems.length === 0 && ready(target));
  if (!reused) {
    if (existsSync(target)) removeCopy(target);
    // The packages are installed in the copy's own folder, never in one that is renamed afterwards: on
    // Windows pnpm links them with junctions, which hold absolute paths, so after a rename every link
    // pointed at the old folder and the copy could not start (Cannot find package, #342). The marker,
    // written last, is what makes the folder a complete install: one without it (an interrupted install)
    // is not reused above, and is installed again.
    copyFiles(from, target, files);
    if (!(await deps(target))) {
      removeCopy(target);
      return { ok: false, message: "The packages of the installed copy could not be installed. Read the messages above, fix the problem, then run ./ethps install again." };
    }
    // repository: where `ethps update` looks for newer releases (a download names it; a clone does not).
    // models: an installer's chat models, kept outside the code and checked against these hashes (models.mjs).
    const marker = { id, version, commit, repository: source?.repository ?? "", installedAt: new Date().toISOString(), data: resolve(data), files: hashes, ...(source?.models ? { models: source.models } : {}) };
    writeFileSync(join(target, LAYOUT.marker), `${JSON.stringify(marker, null, 2)}\n`);
  }
  makeReadOnly(target);

  const previous = before && before.id !== id ? before.id : before?.previous;
  writeFileSync(join(home, LAYOUT.currentFile), `${JSON.stringify({ id, path: target, ...(previous ? { previous } : {}) }, null, 2)}\n`);
  // Keep this version and the one before it; remove older ones and unfinished copies.
  for (const name of readdirSync(appDir(home))) {
    if (name !== id && name !== previous) removeCopy(join(appDir(home), name));
  }
  return { ok: true, id, path: target, reused };
}

/* ------------------------------------------------------------------ Claude Code */

/**
 * The Claude Code plugin files that start the installed copy's MCP server. Claude Code copies a plugin
 * folder into its own writable cache and runs it from there; this one holds only these two files, and
 * its server command points at the read-only copy. `repoPlugin` is the repository's .claude-plugin/plugin.json.
 */
export function pluginFiles(repoPlugin, appPath, nodeCommand, id) {
  const server = join(appPath, "apps", "mcp", "server.ts").replace(/\\/g, "/");
  const plugin = {
    name: repoPlugin.name,
    version: id,
    description: repoPlugin.description,
    mcpServers: { ethps: { command: nodeCommand, args: ["--experimental-strip-types", server] } },
  };
  const marketplace = {
    name: repoPlugin.name,
    owner: { name: "helloWorld team" },
    plugins: [{ name: repoPlugin.name, source: "./", description: "ETHPS wallet assistant (the installed copy's MCP server)." }],
  };
  return { "plugin.json": plugin, "marketplace.json": marketplace };
}

export function writePlugin(home, files) {
  const dir = join(pluginDir(home), ".claude-plugin");
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), `${JSON.stringify(content, null, 2)}\n`);
  return pluginDir(home);
}

/**
 * The Claude Code rules that stop its file tools from editing the installed code and the plugin that starts
 * it. Edit rules cover every file-editing tool (Write too: Claude Code warns that Write(path) rules are unused).
 */
export function denyRules(home) {
  return [appDir(home), pluginDir(home)].map((dir) => `Edit(${claudeRulePath(dir)}/**)`);
}

/** Claude Code's user settings with `rules` added to permissions.deny; everything else is kept. */
export function withDenyRules(settings, rules) {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new TypeError("not a JSON object");
  const permissions = typeof settings.permissions === "object" && settings.permissions !== null ? settings.permissions : {};
  const deny = Array.isArray(permissions.deny) ? permissions.deny : [];
  return { ...settings, permissions: { ...permissions, deny: [...deny, ...rules.filter((r) => !deny.includes(r))] } };
}
