/* global process */
/**
 * Updates of an installed copy from the repository's releases (#163), for `ethps update` and
 * Settings > System. A clone updates with git instead (cli.mjs update).
 *
 * With `gh` installed and logged in: read the latest release, download the archive for this system and
 * manifest.json, check every file against both, and install it with the new version's own
 * `ethps install` (it keeps this copy's data folder, adds the new version folder and keeps this one for
 * rollback). Without `gh`: say where the Releases page is. A GitHub token is never asked for.
 *
 * No dependencies: Node 22 or later.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInstall, DATA_DIR, LAYOUT, readMarker } from "../../packages/shared/config/install.mjs";
import { ROOT, run, which } from "./system.mjs";

/** "0.2.0" from "v0.2.0" or "0.2.0"; null for anything that is not a plain x.y.z version. */
export function versionFromTag(tag) {
  const m = String(tag ?? "").match(/^v?(\d+\.\d+\.\d+)$/);
  return m ? m[1] : null;
}

/** -1, 0 or 1, comparing x.y.z versions numerically. */
export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}

/** The release archive for this system. */
export const assetName = (platform = process.platform) => LAYOUT.release.assets[platform] ?? LAYOUT.release.assets.linux;

export const releasesPage = (repository) => `https://github.com/${repository}/releases`;

/**
 * Runs `gh` and resolves to { ok, stdout, stderr }, or null when gh is not installed. Never blocks: the
 * control server calls it while `ethps start` supervises the services.
 */
export function ghCli(args) {
  if (!which("gh")) return Promise.resolve(null);
  return new Promise((resolveGh) => {
    execFile("gh", args, { timeout: 300_000, maxBuffer: 1 << 20, windowsHide: true }, (error, stdout, stderr) =>
      resolveGh({ ok: !error, stdout: String(stdout ?? "").trim(), stderr: String(stderr ?? "").trim() }),
    );
  });
}

/**
 * Is there a newer release for the copy in `root`? Never changes anything. Returns
 * { ok, kind, current, latest, tag, newer, canInstall, page, text }: `text` is what to tell the user.
 */
export async function checkForUpdate(root = ROOT, gh = ghCli) {
  const marker = readMarker(root);
  if (!marker) return { ok: false, kind: "clone", newer: false, canInstall: false, text: "This is a git clone: ./ethps update gets new versions with git pull." };
  const current = marker.version ?? "";
  const repository = marker.repository ?? "";
  if (!repository) {
    return { ok: false, kind: "copy", current, newer: false, canInstall: false, text: "This copy was installed from a clone, so its updates come from there: run ./ethps update in that clone." };
  }
  const page = releasesPage(repository);
  const base = { kind: "copy", current, page };
  const auth = await gh(["auth", "status"]);
  if (!auth?.ok) {
    const why = auth === null ? "gh (GitHub's command-line tool) is not installed" : "gh is not logged in";
    return { ok: true, ...base, newer: null, canInstall: false, text: `Updates can't be checked here because ${why}. New versions are on ${page}: download the file for your system, unpack it and run ./ethps install in it.` };
  }
  const view = await gh(["release", "view", "--repo", repository, "--json", "tagName"]);
  if (!view?.ok) {
    if (/release not found/i.test(view?.stderr ?? "")) return { ok: true, ...base, newer: false, canInstall: false, text: "No release has been published yet." };
    return { ok: false, ...base, newer: null, canInstall: false, text: `The releases could not be read (no network, or no access to the repository). Try again later, or look on ${page}.` };
  }
  let tag = "";
  try {
    tag = JSON.parse(view.stdout).tagName ?? "";
  } catch {
    // handled below as an unreadable tag
  }
  const latest = versionFromTag(tag);
  if (!latest) return { ok: false, ...base, newer: null, canInstall: false, text: `The latest release (${tag || "unnamed"}) has no version number ETHPS can read. Look on ${page}.` };
  const newer = compareVersions(latest, current) > 0;
  return {
    ok: true,
    ...base,
    latest,
    tag,
    newer,
    canInstall: newer,
    text: newer ? `ETHPS ${latest} is available (this is ${current}).` : `This is the latest version (${current}).`,
  };
}

/** The archive's files are the release manifest's: same list, same hashes. */
export function sameFiles(a, b) {
  const ka = Object.keys(a ?? {});
  return ka.length > 0 && ka.length === Object.keys(b ?? {}).length && ka.every((k) => a[k] === b?.[k]);
}

/**
 * Downloads, checks and installs the latest release for the copy in `root`. Returns { ok, text }.
 * `install(folder)` runs the unpacked version's own `ethps install` (replaced in tests).
 */
export async function installUpdate(root = ROOT, { gh = ghCli, install = installFrom, extract = unpack, platform = process.platform } = {}) {
  const check = await checkForUpdate(root, gh);
  if (!check.canInstall) return { ok: check.ok, text: check.text };
  const dir = mkdtempSync(join(tmpdir(), "ethps-update-"));
  try {
    const asset = assetName(platform);
    const got = await gh(["release", "download", check.tag, "--repo", readMarker(root).repository, "--pattern", asset, "--pattern", LAYOUT.release.manifest, "--dir", dir]);
    if (!got?.ok) return { ok: false, text: `ETHPS ${check.latest} could not be downloaded (no network, or no access to the repository). Nothing was changed. Try again later, or download it from ${check.page}.` };
    if (!(await extract(join(dir, asset), dir))) return { ok: false, text: `The download of ETHPS ${check.latest} could not be unpacked. Nothing was changed. Download it from ${check.page} instead.` };
    const folder = join(dir, LAYOUT.release.folder);
    let manifest = null;
    try {
      manifest = JSON.parse(readFileSync(join(dir, LAYOUT.release.manifest), "utf8"));
    } catch {
      // handled below
    }
    if (!existsSync(folder) || !sameFiles(readMarker(folder)?.files, manifest?.files) || checkInstall(folder).problems.length) {
      return { ok: false, text: `The download of ETHPS ${check.latest} does not match its release's manifest, so nothing was installed. Try again, or download it from ${check.page}.` };
    }
    if (!(await install(folder))) return { ok: false, text: `ETHPS ${check.latest} could not be installed. Run ./ethps update in a terminal to see why. This version still works.` };
    return { ok: true, text: `ETHPS ${check.latest} is installed. Stop ETHPS and start it again (its icon, or ./ethps start) to use it, and restart Claude Code, Codex or Claude Desktop.` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Unpacks a .tar.gz or .zip into `dir` with the system's tar (bsdtar reads zip on macOS and Windows 10+). */
export async function unpack(archive, dir) {
  if (archive.endsWith(".zip") && process.platform === "linux") return (await run("unzip", ["-q", archive, "-d", dir], { shell: false })) === 0;
  return (await run("tar", [archive.endsWith(".zip") ? "-xf" : "-xzf", archive, "-C", dir], { shell: false })) === 0;
}

/** Installs the unpacked version with its own `ethps install`, keeping this copy's data folder. */
async function installFrom(folder) {
  const cli = join(folder, "scripts", "ethps", "cli.mjs");
  return (await run(process.execPath, [cli, "install"], { cwd: folder, shell: false, env: { ...process.env, [LAYOUT.dataDirEnv]: DATA_DIR } })) === 0;
}
