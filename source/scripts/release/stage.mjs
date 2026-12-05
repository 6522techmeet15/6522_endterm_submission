/* global process, console */
/**
 * Stages a release (#163): the files a user downloads, and the manifest that proves they are unchanged.
 *
 *   node scripts/release/stage.mjs --version 0.2.0 --out dist/release [--repository owner/name]
 *
 * Writes <out>/ETHPS/ (the repository's tracked files without tests, CI and evaluation data, plus
 * ethps-install.json with the version, commit, repository and every file's sha256) and <out>/manifest.json
 * (the same). The release workflow (.github/workflows/release.yml) archives <out>/ETHPS for each system.
 * `ethps install` run from the unpacked download checks every file against that marker before it installs.
 *
 * The version must be package.json's: a tag v0.2.0 releases package.json 0.2.0, so the installed version
 * and the tag always agree. No dependencies: Node 22 or later.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fileHashes, LAYOUT } from "../../packages/shared/config/install.mjs";
import { copyFiles, sourceFiles } from "../ethps/install.mjs";
import { versionFromTag } from "../ethps/release.mjs";
import { capture, ROOT } from "../ethps/system.mjs";

/** The files of a release: everything tracked except the excluded folders (but their kept subfolders). */
export function releaseFiles(files, rules = LAYOUT.release) {
  return files.filter((file) => rules.keep.some((k) => file.startsWith(k)) || !rules.exclude.some((e) => file.startsWith(e)));
}

export { versionFromTag };

/**
 * Copies the release files of the clone `from` to <out>/ETHPS and writes the marker and manifest.json.
 * Returns { dir, marker }.
 */
export function stageRelease({ from, out, version, commit, repository }) {
  const files = releaseFiles(sourceFiles(from) ?? []);
  if (!files.length) throw new Error(`No tracked files were found in ${from}, so nothing was staged. Run it from a git clone of ETHPS, then try again.`);
  const dir = join(out, LAYOUT.release.folder);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFiles(from, dir, files);
  // No data folder: a download keeps its user data in ETHPS's home until it is installed (install.mjs dataDir).
  const marker = { version, commit, repository, files: fileHashes(dir, files) };
  const text = `${JSON.stringify(marker, null, 2)}\n`;
  writeFileSync(join(dir, LAYOUT.marker), text);
  writeFileSync(join(out, LAYOUT.release.manifest), text);

  // The installers' folder: the same files without the chat models, whose hashes it lists under `models`;
  // setup downloads them (<out>/models, archived as ETHPS-models.tar.gz) only for the chat page (models.mjs).
  const isModel = (file) => LAYOUT.release.models.some((m) => file.startsWith(m));
  const installerDir = join(out, LAYOUT.release.installerFolder);
  mkdirSync(installerDir, { recursive: true });
  copyFiles(dir, installerDir, files.filter((f) => !isModel(f)));
  copyFiles(dir, join(out, LAYOUT.release.modelsFolder), files.filter(isModel));
  const pick = (keep) => Object.fromEntries(Object.entries(marker.files).filter(([f]) => keep(f)));
  const installerMarker = { version, commit, repository, files: pick((f) => !isModel(f)), models: pick(isModel) };
  writeFileSync(join(installerDir, LAYOUT.marker), `${JSON.stringify(installerMarker, null, 2)}\n`);
  return { dir, marker, installerDir };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const version = versionFromTag(arg("version"));
  const out = arg("out");
  if (!version || !out) {
    console.error("Usage: node scripts/release/stage.mjs --version <x.y.z or vx.y.z> --out <folder> [--repository owner/name]");
    return 2;
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  if (pkg !== version) {
    console.error(`The tag says version ${version}, but package.json says ${pkg}. Set "version" in package.json to ${version} in a commit, tag that commit, then push the tag again.`);
    return 1;
  }
  const dirty = capture("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: ROOT }).stdout;
  if (dirty) {
    console.error("Tracked files have uncommitted changes, so the release would not match its commit. Commit or undo them (git status lists them), then run this again.");
    return 1;
  }
  const commit = capture("git", ["rev-parse", "HEAD"], { cwd: ROOT }).stdout;
  const { dir, marker } = stageRelease({ from: ROOT, out: resolve(out), version, commit, repository: arg("repository") ?? "" });
  console.log(`Staged ETHPS ${version} (${commit.slice(0, 7)}): ${Object.keys(marker.files).length} files in ${dir}.`);
  return existsSync(dir) ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
