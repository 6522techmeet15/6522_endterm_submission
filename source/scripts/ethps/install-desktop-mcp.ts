/**
 * Adds this repository's wallet MCP server to Claude Desktop (the Claude app's chat), or removes it.
 *
 *   pnpm mcp:desktop                  add it, or update it to this clone
 *   pnpm mcp:desktop --remove         remove it
 *   pnpm mcp:desktop --config <file>  use this config file (Settings > Developer > Edit config opens it)
 *
 * Only the "ethps" entry under mcpServers changes; everything else in the file (the app's own
 * preferences, other servers) is kept, and the old file is saved next to it as .bak. The entry uses
 * absolute paths (this clone, this Node, by a path a Homebrew upgrade keeps) and this shell's PATH, because Claude Desktop starts servers
 * with a small environment and, on macOS, without the terminal's PATH (nvm, Homebrew, Foundry).
 * Claude Desktop reads the file only when it starts: quit it completely, then open it again.
 *
 * Node runs this file directly (type stripping), so it imports only Node and desktop-config.mjs.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configCandidates, pickConfig, stableNode, stablePath } from "./desktop-config.mjs";

export { configCandidates, pickConfig, stableNode, stablePath };

export const SERVER_NAME = "ethps";
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SERVER_PATH = join(REPO_ROOT, "apps", "mcp", "server.ts").replaceAll("\\", "/");

export interface ServerEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export function serverEntry(nodePath: string, serverPath: string, path: string): ServerEntry {
  return { command: nodePath, args: ["--experimental-strip-types", serverPath], env: { PATH: path } };
}

/** The config with our entry set (or removed when `entry` is null); every other key is kept. */
export function withServer(config: unknown, entry: ServerEntry | null): Record<string, unknown> {
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new TypeError("not a JSON object");
  const current = config as Record<string, unknown>;
  const servers = typeof current.mcpServers === "object" && current.mcpServers !== null ? { ...(current.mcpServers as Record<string, unknown>) } : {};
  if (entry === null) delete servers[SERVER_NAME];
  else servers[SERVER_NAME] = entry;
  return { ...current, mcpServers: servers };
}

/**
 * Our entry for this Node and this copy. A Homebrew Node is named by its "opt" link, not its versioned folder,
 * which the next `brew upgrade node` deletes (stableNode).
 */
function desktopEntry(): ServerEntry {
  const node = stableNode(process.execPath);
  return serverEntry(node, SERVER_PATH, stablePath(process.env.PATH ?? "", process.execPath, node));
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function main(argv: readonly string[]): void {
  const remove = argv.includes("--remove");
  const configFlag = argv.indexOf("--config");
  const given = configFlag >= 0 ? argv[configFlag + 1] : undefined;
  if (configFlag >= 0 && !given) fail("--config needs the config file's path after it. Find it in Claude Desktop under Settings > Developer > Edit config, then run this again.");

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (!remove && (major < 22 || (major === 22 && minor < 6))) fail(`This needs Node 22.6 or newer, but this is Node ${process.versions.node}. Update Node, then run this again.`);
  if (!remove && !existsSync(join(REPO_ROOT, "node_modules", "@modelcontextprotocol", "sdk"))) {
    fail("The wallet server's packages are not installed, so Claude Desktop was not changed. Run pnpm install in the repository, then run this again.");
  }

  const file = given ?? pickConfig(configCandidates(process.platform, process.env, homedir()));
  if (!file) {
    fail("Claude Desktop's settings were not found on this computer, so nothing was changed. Open Claude Desktop once, or pass the file from Settings > Developer > Edit config with --config, then run this again.");
  }

  let config: unknown = {};
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      fail(`${file} is not valid JSON, so it was not changed. Fix it in Claude Desktop (Settings > Developer > Edit config) or pass another file with --config, then run this again.`);
    }
  }
  let updated: Record<string, unknown>;
  try {
    updated = withServer(config, remove ? null : desktopEntry());
  } catch {
    fail(`${file} does not hold a JSON object, so it was not changed. Fix it in Claude Desktop (Settings > Developer > Edit config), then run this again.`);
  }

  try {
    if (existsSync(file)) copyFileSync(file, `${file}.bak`);
    writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
  } catch {
    fail(`${file} could not be written, so Claude Desktop was not changed. Close programs that may have it open, check you can edit it, then run this again.`);
  }
  process.stdout.write(
    remove
      ? `Removed the wallet server from ${file}.\nQuit Claude Desktop completely (tray or menu bar icon, Quit) and open it again.\n`
      : `Added the wallet server to ${file} (the old file is saved as .bak).\nQuit Claude Desktop completely (tray or menu bar icon, Quit) and open it again, then ask Claude about your wallet.\nIf you install Foundry or move this clone later, run this again.\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
