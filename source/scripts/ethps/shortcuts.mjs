/* global process */
/**
 * The ETHPS icon (#165): a desktop and app-menu shortcut that starts ETHPS and opens the page, so nobody
 * needs a terminal. Clicking it runs `cli.mjs open` with the Node that made it:
 *
 *   Linux    ~/.local/share/applications/ethps.desktop (the app menu), and a copy on the desktop
 *   macOS    ~/Applications/ETHPS.app (Spotlight, Launchpad), a folder with Info.plist and a script
 *   Windows  ETHPS.lnk on the desktop and in the Start Menu, running ethps-open.vbs in the ETHPS home
 *            folder through wscript, so no console window opens
 *
 * A shortcut runs the installed copy when there is one (the code MCP clients run, read-only, #67), else
 * this clone. `ethps setup`, `ethps install` and `ethps update` write them again whenever that changes.
 * The icon is assets/ethps.svg (the page's sidebar mark); the .png, .ico and .icns are made from it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ethpsHome } from "../../packages/shared/config/install.mjs";
import { currentInstall, isInstalledCopy } from "./install.mjs";
import { capture, IS_MAC, IS_WINDOWS, ROOT } from "./system.mjs";

const NAME = "ETHPS";
const COMMENT = "The wallet assistant: starts ETHPS and opens it in your browser";

/**
 * The folder a shortcut starts: the installed copy when it can run the chat page, else this clone. An
 * unpacked download (#163) is never it: it may be a temporary folder (ethps update unpacks there).
 */
export function launchTarget(root = ROOT, home = ethpsHome()) {
  const copy = isInstalledCopy(root) ? root : (currentInstall(home)?.path ?? null);
  return copy && existsSync(join(copy, "packages", "agent", ".venv")) ? copy : root;
}

const cliOf = (appDir) => join(appDir, "scripts", "ethps", "cli.mjs");
const iconOf = (appDir, ext) => join(appDir, "scripts", "ethps", "assets", `ethps.${ext}`);

/**
 * Characters a path in a shortcut may not have. Each format quotes differently (desktop entries, shell,
 * VBScript); refusing these few keeps every one of them simple and safe. Real install paths never have them.
 */
const UNSAFE = /["'`$\\%\r\n]/;
const UNSAFE_WINDOWS = /["%\r\n]/;

/** The problem with these paths for this platform, or null. */
export function unsafePath(paths, platform = process.platform) {
  const bad = paths.find((p) => (platform === "win32" ? UNSAFE_WINDOWS : UNSAFE).test(p));
  return bad ? `The ETHPS icon can't be made because this path has a quote, $, % or backslash in it: ${bad}. Move ETHPS to a plain folder, then run ./ethps shortcuts.` : null;
}

/* ------------------------------------------------------------------ file contents (pure) */

/** Linux: a freedesktop.org desktop entry. */
export function desktopEntry({ node, cli, icon }) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${NAME}`,
    `Comment=${COMMENT}`,
    `Exec="${node}" "${cli}" open`,
    `Icon=${icon}`,
    "Terminal=false",
    "Categories=Office;Finance;",
    "StartupNotify=false",
    "",
  ].join("\n");
}

/** macOS: the app bundle's Info.plist. */
export function macInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${NAME}</string>
  <key>CFBundleDisplayName</key><string>${NAME}</string>
  <key>CFBundleIdentifier</key><string>local.ethps.launcher</string>
  <key>CFBundleExecutable</key><string>ETHPS</string>
  <key>CFBundleIconFile</key><string>ethps.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;
}

/** macOS: the bundle's executable. */
export function macLauncher({ node, cli }) {
  return `#!/bin/sh\nexec '${node}' '${cli}' open\n`;
}

/** Windows: runs the command with its window hidden (0), without waiting. */
export function windowsVbs({ node, cli }) {
  const q = (s) => `""${s.replace(/"/g, '""')}""`;
  return `CreateObject("WScript.Shell").Run "${q(node)} ${q(cli)} open", 0, False\r\n`;
}

/* ------------------------------------------------------------------ where they go */

function linuxDesktopDir() {
  const r = process.env.XDG_DESKTOP_DIR ? null : capture("xdg-user-dir", ["DESKTOP"]);
  const dir = process.env.XDG_DESKTOP_DIR || (r?.ok && r.stdout ? r.stdout : join(homedir(), "Desktop"));
  // xdg-user-dir answers $HOME when there is no desktop folder: then there is no desktop to put one on.
  return dir !== homedir() && existsSync(dir) ? dir : null;
}

function windowsFolder(name) {
  const r = capture("powershell", ["-NoProfile", "-Command", `[Environment]::GetFolderPath('${name}')`]);
  return r.ok && r.stdout ? r.stdout : null;
}

/** The files and folders this computer's shortcuts are (some may not exist). */
export function shortcutPaths() {
  if (IS_WINDOWS) {
    return [windowsFolder("Desktop"), windowsFolder("Programs")].filter(Boolean).map((dir) => join(dir, `${NAME}.lnk`));
  }
  if (IS_MAC) return [join(homedir(), "Applications", `${NAME}.app`)];
  const apps = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "applications", "ethps.desktop");
  const desktop = linuxDesktopDir();
  return [apps, ...(desktop ? [join(desktop, "ethps.desktop")] : [])];
}

const windowsLauncher = () => join(ethpsHome(), "ethps-open.vbs");

/** The file whose text names the folder a shortcut starts (to see whether it is still the right one). */
function launcherFile(paths) {
  if (IS_WINDOWS) return windowsLauncher();
  if (IS_MAC) return join(paths[0], "Contents", "MacOS", "ETHPS");
  return paths[0];
}

/** { present, cli }: whether the shortcuts exist, and the cli.mjs they run (null when unknown). */
export function shortcutStatus() {
  const paths = shortcutPaths();
  if (!paths.length || !paths.every(existsSync)) return { present: false, cli: null };
  try {
    const text = readFileSync(launcherFile(paths), "utf8");
    const cli = /(?:"|')([^"']*cli\.mjs)(?:"|')/.exec(text.replace(/""/g, '"'))?.[1] ?? null;
    return { present: true, cli };
  } catch {
    return { present: false, cli: null };
  }
}

/** True when the shortcuts exist and start `appDir` with this Node. */
export function shortcutsCurrent(appDir = launchTarget()) {
  const s = shortcutStatus();
  return s.present && s.cli === cliOf(appDir);
}

/* ------------------------------------------------------------------ writing and removing */

/**
 * Writes the shortcuts for `appDir` (default: launchTarget()). Resolves to { ok: true, paths } or
 * { ok: false, message }. Writing again replaces them, so it is also how they follow an upgrade.
 */
/**
 * The Node the icon starts (#330): the one ETHPS installed for this user when there is one, since it stays
 * where it is. A Node from nvm, Volta or Homebrew can move or vanish on its next upgrade, which would break
 * the icon without a message. Else the Node running now. Exported for tests.
 */
export function iconNode({ home = ethpsHome(), current = process.execPath, exists = existsSync } = {}) {
  const version = `v${process.versions.node}`;
  const name = IS_WINDOWS ? `node-${version}-win-${process.arch}` : `node-${version}`;
  // The ETHPS Node matching this one, or any ETHPS Node folder: ./ethps and ethps.cmd install exactly one.
  const candidates = [join(home, name), ...(exists(home) ? readdirSync(home).filter((n) => n.startsWith("node-v")).map((n) => join(home, n)) : [])];
  for (const dir of candidates) {
    const bin = IS_WINDOWS ? join(dir, "node.exe") : join(dir, "bin", "node");
    if (exists(bin)) return bin;
  }
  return current;
}

export async function writeShortcuts({ appDir = launchTarget(), node = iconNode() } = {}) {
  const cli = cliOf(appDir);
  const problem = unsafePath([node, cli, appDir]);
  if (problem) return { ok: false, message: problem };
  const paths = shortcutPaths();
  if (!paths.length) return { ok: false, message: "No desktop or app menu folder was found, so no icon was made. Start ETHPS with ./ethps start instead." };
  try {
    if (IS_WINDOWS) {
      const vbs = windowsLauncher();
      mkdirSync(ethpsHome(), { recursive: true });
      writeFileSync(vbs, windowsVbs({ node, cli }));
      // The paths reach PowerShell as environment variables, never as part of its script.
      const script = [
        "$s = New-Object -ComObject WScript.Shell",
        "foreach ($p in $env:ETHPS_LNKS.Split('|')) {",
        "  $l = $s.CreateShortcut($p)",
        "  $l.TargetPath = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
        "  $l.Arguments = '\"' + $env:ETHPS_VBS + '\"'",
        "  $l.IconLocation = $env:ETHPS_ICON",
        "  $l.Description = $env:ETHPS_COMMENT",
        "  $l.Save()",
        "}",
      ].join("\n");
      const r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
        env: { ...process.env, ETHPS_LNKS: paths.join("|"), ETHPS_VBS: vbs, ETHPS_ICON: iconOf(appDir, "ico"), ETHPS_COMMENT: COMMENT },
        stdio: "ignore",
      });
      if (r.status !== 0) return { ok: false, message: "Windows did not create the shortcuts. Start ETHPS with ethps start instead, and tell the team." };
    } else if (IS_MAC) {
      const app = paths[0];
      rmSync(app, { recursive: true, force: true });
      mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
      mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
      writeFileSync(join(app, "Contents", "Info.plist"), macInfoPlist());
      writeFileSync(join(app, "Contents", "MacOS", "ETHPS"), macLauncher({ node, cli }), { mode: 0o755 });
      writeFileSync(join(app, "Contents", "Resources", "ethps.icns"), readFileSync(iconOf(appDir, "icns")));
    } else {
      const entry = desktopEntry({ node, cli, icon: iconOf(appDir, "png") });
      for (const path of paths) {
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, entry, { mode: 0o755 });
        chmodSync(path, 0o755);
      }
      // GNOME runs a desktop file on the desktop only once it is marked trusted; elsewhere this does nothing.
      if (paths[1]) spawnSync("gio", ["set", paths[1], "metadata::trusted", "true"], { stdio: "ignore" });
      spawnSync("update-desktop-database", [join(paths[0], "..")], { stdio: "ignore" });
    }
    return { ok: true, paths };
  } catch (e) {
    return { ok: false, message: `The ETHPS icon could not be written (${e?.code ?? "error"}). Check that your desktop and app folders can be written to, then run ./ethps shortcuts.` };
  }
}

/** Removes the shortcuts (and the Windows launcher). Returns the paths that were there. */
export function removeShortcuts() {
  const paths = [...shortcutPaths(), ...(IS_WINDOWS ? [windowsLauncher()] : [])];
  const removed = paths.filter(existsSync);
  for (const path of removed) rmSync(path, { recursive: true, force: true });
  return removed;
}
