/* global process */
/**
 * Foundry, Ollama and uv installed for this user only, from their official GitHub releases (#325): no admin
 * rights, no sudo, no Homebrew, no winget and no bash, so a double-click install works on every computer.
 * uv's own install script is not used: it skips its checksum on every Mac, where there is no `sha256sum`.
 *
 * Each archive is pinned to a release, checked against the checksum that release publishes, and unpacked
 * into toolsDir() (system.mjs), which `which` and every program ETHPS starts search (extraBinDirs).
 * A tool already on the computer is used as it is: these run only when it is missing.
 */
import { chmodSync, constants, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { downloadFile, IS_WINDOWS, run, toolsDir, which } from "./system.mjs";

export const FOUNDRY_VERSION = "1.10.1";
export const OLLAMA_VERSION = "0.40.19";
/** The uv release the Python side was tested with. */
export const UV_VERSION = "0.13.7";

const CPU = arch() === "arm64" ? "arm64" : arch() === "x64" ? "amd64" : null;

/** The release file for this computer, or null when there is none. Exported for tests. */
export function foundryAsset(platform = process.platform, cpu = CPU) {
  if (!cpu) return null;
  const os = platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  if (!os || (os === "win32" && cpu !== "amd64")) return null;
  return `foundry_v${FOUNDRY_VERSION}_${os}_${cpu}.${os === "win32" ? "zip" : "tar.gz"}`;
}

/** The release file for this computer, or null. macOS: the command-line build (no app, no menu bar icon). */
export function ollamaAsset(platform = process.platform, cpu = CPU) {
  if (!cpu) return null;
  if (platform === "darwin") return "ollama-darwin.tgz";
  if (platform === "win32") return `ollama-windows-${cpu}.zip`;
  if (platform === "linux") return `ollama-linux-${cpu}.tar.zst`;
  return null;
}

/** The release file for this computer, or null. Linux: the glibc build, as uv's own installer picks on most systems. */
export function uvAsset(platform = process.platform, cpu = CPU) {
  const target = cpu === "arm64" ? "aarch64" : cpu === "amd64" ? "x86_64" : null;
  if (!target) return null;
  if (platform === "darwin") return `uv-${target}-apple-darwin.tar.gz`;
  if (platform === "win32") return `uv-${target}-pc-windows-msvc.zip`;
  if (platform === "linux") return `uv-${target}-unknown-linux-gnu.tar.gz`;
  return null;
}

const foundryUrl = (file) => `https://github.com/foundry-rs/foundry/releases/download/v${FOUNDRY_VERSION}/${file}`;
const ollamaUrl = (file) => `https://github.com/ollama/ollama/releases/download/v${OLLAMA_VERSION}/${file}`;
const uvUrl = (file) => `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${file}`;

/** The hash for `file` in a checksum list ("<hash>  ./file" or "<hash> *file" lines), or "". Exported for tests. */
export function hashFor(list, file) {
  for (const line of list.split(/\r?\n/)) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name && name.replace(/^[*.]?\/?/, "") === file && /^[0-9a-f]{64}$/i.test(hash)) return hash.toLowerCase();
  }
  return "";
}

async function fetchText(url) {
  const dir = mkdtempSync(join(tmpdir(), "ethps-sum-"));
  try {
    const file = join(dir, "sums");
    if (!(await downloadFile(url, file, { stallMs: 30_000 }))) return "";
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Unpacks an archive into `dest`. tar comes with Linux, macOS and Windows 10 or later (Windows's tar
 * also reads .zip). A .tar.zst is decompressed by Node when it can (Node 22.15 or later), else by tar.
 */
async function unpack(archive, dest) {
  mkdirSync(dest, { recursive: true });
  if (archive.endsWith(".tar.zst")) {
    if (typeof zlib.createZstdDecompress === "function") {
      const tar = join(dest, "..", `${archive.split(/[\\/]/).pop()}.tar`);
      await pipeline(createReadStream(archive), zlib.createZstdDecompress(), createWriteStream(tar));
      try {
        return (await run("tar", ["-xf", tar, "-C", dest], { shell: false })) === 0;
      } finally {
        rmSync(tar, { force: true });
      }
    }
    return (await run("tar", ["--zstd", "-xf", archive, "-C", dest], { shell: false })) === 0;
  }
  const flags = archive.endsWith(".zip") ? "-xf" : "-xzf";
  return (await run("tar", [flags, archive, "-C", dest], { shell: false })) === 0;
}

/**
 * Downloads `file` (checked against `hash`), unpacks it into a fresh folder and only then puts that
 * folder at toolsDir()/<name>, so an interrupted install never leaves half a tool behind. `folder`: the
 * archive's own top folder, whose contents go there instead (uv's archives keep their programs in one).
 */
async function installRelease(name, url, hash, folder = "") {
  if (!hash) return false;
  const root = toolsDir();
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, `.${name}-`));
  try {
    const archive = join(work, url.split("/").pop());
    if (!(await downloadFile(url, archive, { sha256: hash }))) return false;
    const unpacked = join(work, "unpacked");
    if (!(await unpack(archive, unpacked))) return false;
    rmSync(archive, { force: true });
    const contents = folder ? join(unpacked, folder) : unpacked;
    if (!existsSync(contents)) return false;
    const target = join(root, name);
    rmSync(target, { recursive: true, force: true });
    renameSync(contents, target);
    if (!IS_WINDOWS) makeExecutable(target);
    return true;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Makes the programs at the top of a tool's folder (and its bin/) runnable: some archives lose the bit. */
function makeExecutable(dir) {
  for (const sub of [dir, join(dir, "bin")]) {
    if (!existsSync(sub)) continue;
    for (const entry of readdirSync(sub)) {
      const path = join(sub, entry);
      const st = statSync(path);
      if (st.isFile() && !entry.includes(".")) chmodSync(path, st.mode | constants.S_IXUSR);
    }
  }
}

/** Installs Foundry (anvil, cast, forge) for this user. Resolves to true when anvil runs. */
export async function installFoundry() {
  const file = foundryAsset();
  if (!file) return false;
  const sums = await fetchText(foundryUrl(file.replace(/\.(zip|tar\.gz)$/, ".sha256")));
  return (await installRelease("foundry", foundryUrl(file), hashFor(sums, file))) && Boolean(which("anvil"));
}

/** Installs Ollama for this user. Resolves to true when the ollama command runs. */
export async function installOllama() {
  const file = ollamaAsset();
  if (!file) return false;
  const sums = await fetchText(ollamaUrl("sha256sum.txt"));
  return (await installRelease("ollama", ollamaUrl(file), hashFor(sums, file))) && Boolean(which("ollama"));
}

/** The folder inside uv's archive that holds its programs: the file's name without .tar.gz; none in a .zip. */
export const uvFolder = (file) => (file.endsWith(".tar.gz") ? file.slice(0, -".tar.gz".length) : "");

/**
 * Installs uv (uv, uvx) for this user into toolsDir()/uv, which is first on ETHPS's PATH (system.mjs
 * ownBinDirs). Resolves to true when the uv program is there.
 */
export async function installUv() {
  const file = uvAsset();
  if (!file) return false;
  const sums = await fetchText(uvUrl(`${file}.sha256`));
  if (!(await installRelease("uv", uvUrl(file), hashFor(sums, file), uvFolder(file)))) return false;
  return existsSync(join(toolsDir(), "uv", IS_WINDOWS ? "uv.exe" : "uv"));
}

/** True on a computer these releases cover. */
export const canInstallFoundry = () => Boolean(foundryAsset());
export const canInstallOllama = () => Boolean(ollamaAsset());
export const canInstallUv = () => Boolean(uvAsset());
