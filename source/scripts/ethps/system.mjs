/* global process, console, fetch, setTimeout, clearTimeout, AbortController */
/**
 * Small helpers for the `ethps` command: run programs, find them on PATH, ask questions, open URLs.
 * No dependencies: Node 22 or later.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const IS_WINDOWS = platform() === "win32";
export const IS_MAC = platform() === "darwin";

/**
 * Where ETHPS installs its own pinned tools (tools.mjs, and uv): searched before the rest of PATH, so a
 * tool ETHPS installed because the one found was too old is the one that runs.
 */
export function ownBinDirs(home = homedir()) {
  const tools = toolsDir(home);
  return [join(tools, "uv"), join(tools, "foundry"), join(tools, "ollama"), join(tools, "ollama", "bin")];
}

/** Folders where per-user installers put programs, so a tool installed a moment ago is found without a new terminal. */
export function extraBinDirs(home = homedir()) {
  return [join(home, ".local", "bin"), join(home, ".cargo", "bin"), join(home, ".foundry", "bin"), join(home, ".ollama", "bin")];
}

/** The folder ETHPS unpacks the tools it installs itself into: no admin rights, no package manager (#325). */
export function toolsDir(home = homedir()) {
  return IS_WINDOWS ? join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "ethps", "tools") : join(home, ".local", "share", "ethps", "tools");
}

/** PATH with the per-user install folders added, for this process and the programs it starts. */
export function widenPath() {
  // This Node's own folder first: corepack sits next to it, and the ETHPS icon starts Node by its full path.
  // Then ETHPS's own tools, before an older copy elsewhere on PATH.
  const parts = [dirname(process.execPath), ...ownBinDirs(), ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)].filter((d, i, all) => all.indexOf(d) === i);
  for (const dir of extraBinDirs()) if (!parts.includes(dir)) parts.push(dir);
  process.env.PATH = parts.join(delimiter);
}

/** Full path of a program on PATH, or null. */
export function which(name, path = process.env.PATH) {
  const exts = IS_WINDOWS ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase()) : [""];
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of IS_WINDOWS ? ["", ...exts] : exts) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Runs a program and returns { ok, code, stdout, stderr }. Never throws. */
export function capture(cmd, args = [], options = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: IS_WINDOWS, timeout: 60_000, ...options });
  return { ok: r.status === 0, code: r.status, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

/** First line of `<cmd> --version`, or null when the program is missing or fails. */
export function versionOf(cmd, args = ["--version"]) {
  if (!which(cmd)) return null;
  const r = capture(cmd, args);
  if (!r.ok) return null;
  // Some tools print warnings first (Ollama does when its server is not running): prefer the version line.
  // Ollama prints its running server's version first and, when that differs, its own as "client version".
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /client version/i.test(l)) ?? lines.find((l) => /\d+\.\d+/.test(l)) ?? lines[0] ?? "";
}

/**
 * Where installer output also goes, line by line, while the setup page runs (#324): the page shows the
 * running step's last line (a model download's progress) and a failed step's last lines. null: output
 * goes straight to the terminal, as before.
 */
let outputSink = null;
export function setOutputSink(sink) {
  outputSink = sink;
}

/** The programs `run` started that are still running, so a cancelled setup can stop them. */
const running = new Set();
/** Stops every program `run` started (the setup page's Cancel). */
export function stopRunning() {
  for (const child of running) {
    if (IS_WINDOWS && child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGTERM");
  }
}

/** Splits a stream into lines (progress bars redraw with \r: each redraw counts as a line). */
function forwardLines(stream, out, onLine) {
  let rest = "";
  const send = (line) => {
    outputSink?.(line);
    onLine?.(line);
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    out.write(chunk);
    const parts = (rest + chunk).split(/\r\n|\r|\n/);
    rest = parts.pop() ?? "";
    for (const line of parts) if (line.trim()) send(line);
  });
  stream.on("end", () => rest.trim() && send(rest));
}

/**
 * Runs a program with the user's terminal attached. Resolves to the exit code.
 * `idleMs`: stop it when it prints nothing for that long (a stalled download), resolving to 124.
 * `onLine`: also called with each line it prints (its output still reaches the terminal).
 */
export function run(cmd, args = [], { idleMs = 0, onLine, ...options } = {}) {
  return new Promise((resolveRun) => {
    // With a sink, stdout and stderr pass through it on their way to the terminal; stdin stays the terminal's.
    const piped = (outputSink || idleMs || onLine) && !options.stdio;
    const child = spawn(cmd, args, { stdio: piped ? ["inherit", "pipe", "pipe"] : "inherit", shell: IS_WINDOWS, ...options });
    running.add(child);
    let idle = null;
    const quiet = () => {
      outputSink?.(`Nothing happened for ${Math.round(idleMs / 60_000)} minutes, so it was stopped.`);
      child.kill("SIGTERM");
    };
    const poke = () => {
      if (!idleMs) return;
      clearTimeout(idle);
      idle = setTimeout(quiet, idleMs);
    };
    if (piped) {
      forwardLines(child.stdout, process.stdout, onLine);
      forwardLines(child.stderr, process.stderr, onLine);
      child.stdout.on("data", poke);
      child.stderr.on("data", poke);
    }
    poke();
    const done = (code) => {
      clearTimeout(idle);
      running.delete(child);
      resolveRun(code);
    };
    child.on("error", () => done(127));
    child.on("exit", (code, signal) => done(code ?? (signal ? 124 : 1)));
  });
}

/**
 * Downloads `url` to `dest`, streaming to disk (a local model runtime is over 1 GB). Tries `tries` times;
 * a try fails when no data arrives for `stallMs`. With `sha256`, the file must have that hash. Resolves to
 * true when the whole, right file arrived. Only `dest` is written, and only when it is complete.
 */
export async function downloadFile(url, dest, { tries = 3, stallMs = 60_000, waitMs = 3000, sha256 = "" } = {}) {
  const { createWriteStream, renameSync, rmSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const part = `${dest}.part`;
  // Node's fetch ignores HTTPS_PROXY and the system's certificates: behind a proxy, curl goes first.
  if (proxyConfigured() && (await curlDownload(url, dest, sha256))) return true;
  let answered = false; // the server replied (an HTTP error, a wrong file): curl would get the same
  for (let attempt = 1; attempt <= tries; attempt++) {
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), stallMs);
    const out = createWriteStream(part);
    try {
      const response = await fetch(url, { signal: controller.signal, redirect: "follow" });
      // error-message-ok: internal; the user sees the "download failed, try N of M" line built from it
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const hash = createHash("sha256");
      const total = Number(response.headers.get("content-length")) || 0;
      let got = 0;
      let shown = -1;
      for await (const chunk of response.body) {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), stallMs);
        hash.update(chunk);
        got += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        // Progress for the setup page, every 5 %.
        const percent = total ? Math.floor((got / total) * 20) * 5 : -1;
        if (percent !== shown && total) {
          shown = percent;
          outputSink?.(`Downloading: ${percent}% of ${Math.round(total / 1e6)} MB`);
        }
      }
      clearTimeout(timer);
      await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
      // error-message-ok: internal; shown in the "download failed" line
      if (sha256 && hash.digest("hex") !== sha256.toLowerCase()) throw new Error("the file does not match its published checksum");
      renameSync(part, dest);
      return true;
    } catch (error) {
      clearTimeout(timer);
      out.destroy();
      rmSync(part, { force: true });
      if (/^HTTP \d|checksum/.test(error?.message ?? "")) answered = true;
      const why = downloadError(error);
      outputSink?.(`Download of ${url} failed (${why}), try ${attempt} of ${tries}.`);
      console.log(`  Download of ${url} failed (${why}), try ${attempt} of ${tries}.`);
      if (attempt < tries) await new Promise((r) => setTimeout(r, waitMs * attempt));
    }
  }
  // Last: curl, which uses the system's proxy settings and certificates (a network that inspects HTTPS).
  if (!answered && !proxyConfigured() && (await curlDownload(url, dest, sha256))) return true;
  return false;
}

/** HTTPS_PROXY or HTTP_PROXY (either case) is set. */
export function proxyConfigured(env = process.env) {
  return ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].some((k) => (env[k] ?? "").trim() !== "");
}

/** A failed download's reason, in words: certificate and proxy problems say what they are. */
export function downloadError(error) {
  if (error?.name === "AbortError") return "no data for a while";
  const code = error?.cause?.code ?? error?.code ?? "";
  if (/CERT|SSL|TLS|SELF_SIGNED/i.test(code)) {
    return "this network replaces the site's security certificate (a company or university network inspecting HTTPS); ETHPS retries with curl, which trusts this computer's certificates";
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return "the site's name could not be looked up: no internet, or a proxy is needed (set HTTPS_PROXY)";
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/.test(code)) return `the connection failed (${code}); behind a proxy, set HTTPS_PROXY`;
  return error?.message === "fetch failed" && code ? code : (error?.message ?? "error");
}

/** Downloads with curl into `dest` (checked against `sha256`). False when curl is missing or the download failed. */
async function curlDownload(url, dest, sha256 = "") {
  const curl = which("curl");
  if (!curl) return false;
  const { renameSync, rmSync } = await import("node:fs");
  const part = `${dest}.part`;
  rmSync(part, { force: true });
  outputSink?.(`Downloading ${url} with curl…`);
  const code = await run(curl, ["-fsSL", "--retry", "3", "--connect-timeout", "20", "--speed-limit", "1024", "--speed-time", "60", "-o", part, url], { shell: false });
  if (code !== 0) {
    rmSync(part, { force: true });
    return false;
  }
  if (sha256) {
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    if (createHash("sha256").update(readFileSync(part)).digest("hex") !== sha256.toLowerCase()) {
      rmSync(part, { force: true });
      console.log(`  The download of ${url} does not match its published checksum.`);
      return false;
    }
  }
  renameSync(part, dest);
  return true;
}

/**
 * Env for a second try of pnpm, Corepack or uv after a failure: trust this computer's certificates (a
 * network that inspects HTTPS). Node: --use-system-ca, where this Node has it; uv: UV_NATIVE_TLS.
 */
export function systemCaEnv(env = process.env) {
  const out = { ...env, UV_NATIVE_TLS: "1" };
  const probe = spawnSync(process.execPath, ["--use-system-ca", "-e", "0"], { timeout: 10_000 });
  if (probe.status === 0 && !(env.NODE_OPTIONS ?? "").includes("--use-system-ca")) out.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --use-system-ca`.trim();
  return out;
}

/** The Corepack ETHPS installs for itself when Node's own one cannot run pnpm (see ensureCorepack). */
export const COREPACK_VERSION = "0.34.0";
const ownCorepackDir = () => join(toolsDir(), "corepack");
const ownCorepackJs = () => join(ownCorepackDir(), "node_modules", "corepack", "dist", "corepack.js");
/**
 * A path as one argument for run() and capture(), which use a shell on Windows: in quotes when it has a
 * space (C:\Users\First Last\...), else the shell splits it. Exported for components.mjs and tests.
 */
export const quoted = (p, windows = IS_WINDOWS) => (windows && /\s/.test(p) ? `"${p}"` : p);

/**
 * The command that runs pnpm: ["corepack", "pnpm"], or ETHPS's own Corepack when Node's could not.
 * Node's Corepack fails on older Node (out-of-date npm signing keys: "Cannot find matching keyid"),
 * and some Node builds (Homebrew's Node 25, some Linux packages) have none at all.
 */
export function pnpmCommand() {
  return existsSync(ownCorepackJs()) ? [quoted(process.execPath), quoted(ownCorepackJs()), "pnpm"] : ["corepack", "pnpm"];
}

/** Env for Corepack: never stop to ask before downloading pnpm. */
export const COREPACK_ENV = { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };

/**
 * Makes sure pnpm runs: tries Node's Corepack, and when that fails installs a current Corepack into the
 * ETHPS tools folder with npm (no admin rights) and uses that one from then on. True when pnpm works.
 */
export async function ensureCorepack() {
  const works = (env = COREPACK_ENV) => {
    const [cmd, ...args] = pnpmCommand();
    return capture(cmd, [...args, "--version"], { cwd: ROOT, env, timeout: 180_000 }).ok;
  };
  if (works()) return true;
  // A network that inspects HTTPS: Corepack downloads pnpm once (then it is cached), trusting this computer's certificates.
  if (works(systemCaEnv(COREPACK_ENV))) return true;
  if (existsSync(ownCorepackJs())) rmSync(ownCorepackDir(), { recursive: true, force: true }); // a broken copy: start over
  console.log(`Node's Corepack could not run pnpm, so ETHPS is installing Corepack ${COREPACK_VERSION} for itself (no admin rights needed)…`);
  const npm = which("npm") ?? join(dirname(process.execPath), IS_WINDOWS ? "npm.cmd" : "npm");
  mkdirSync(ownCorepackDir(), { recursive: true });
  const npmArgs = ["install", "--prefix", quoted(ownCorepackDir()), "--no-save", "--no-audit", "--no-fund", "--loglevel=error", `corepack@${COREPACK_VERSION}`];
  let code = await run(quoted(npm), npmArgs, { cwd: ownCorepackDir() });
  if (code !== 0) code = await run(quoted(npm), npmArgs, { cwd: ownCorepackDir(), env: systemCaEnv() });
  if (code !== 0 || !existsSync(ownCorepackJs())) {
    rmSync(ownCorepackDir(), { recursive: true, force: true });
    return false;
  }
  return works() || works(systemCaEnv(COREPACK_ENV));
}

/** pnpm through corepack, so nobody has to run `corepack enable` (which can need admin rights). */
export function pnpm(args, options = {}) {
  const [cmd, ...pre] = pnpmCommand();
  return run(cmd, [...pre, ...args], { cwd: ROOT, ...options });
}

/** Opens a URL in the default browser. Returns false when no opener worked. */
export function openUrl(url) {
  const [cmd, args] = IS_WINDOWS ? ["cmd", ["/c", "start", "", url]] : IS_MAC ? ["open", [url]] : ["xdg-open", [url]];
  const r = spawnSync(cmd, args, { stdio: "ignore", shell: false });
  return r.status === 0;
}

export const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

let rl = null;
function lineReader() {
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  return rl;
}
export function closePrompts() {
  rl?.close();
  rl = null;
}

/** Asks a question; returns the trimmed answer. */
export function ask(question) {
  return new Promise((resolveAsk) => lineReader().question(question, (a) => resolveAsk(a.trim())));
}

/** Yes/no question with a default. */
export async function confirm(question, defaultYes = true) {
  const a = (await ask(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
  if (!a) return defaultYes;
  return a === "y" || a === "yes";
}

/** Numbered choice; returns the chosen option's `value`. `options`: [{ value, label }]. */
export async function choose(question, options, defaultIndex = 0) {
  console.log(`\n${question}`);
  options.forEach((o, i) => console.log(`  ${i + 1}) ${o.label}${i === defaultIndex ? "  (default)" : ""}`));
  for (;;) {
    const a = await ask(`Choose 1-${options.length} [${defaultIndex + 1}]: `);
    if (!a) return options[defaultIndex].value;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1].value;
    console.log(`Type a number from 1 to ${options.length}.`);
  }
}

/** Asks for a secret without echoing it. */
export function askSecret(question) {
  return new Promise((resolveAsk) => {
    const reader = lineReader();
    const output = process.stdout;
    output.write(question);
    const original = reader._writeToOutput;
    reader._writeToOutput = () => {};
    reader.question("", (answer) => {
      reader._writeToOutput = original;
      output.write("\n");
      resolveAsk(answer.trim());
    });
  });
}

export const tick = (ok) => (ok ? "✓" : "✗");

/**
 * Tells the user something without a terminal (the ETHPS icon). "info" is a passing notification; "error"
 * a dialog that stays until closed. The text reaches each tool as an argument or environment variable,
 * never inside a script. Does nothing when no tool is found.
 */
/**
 * A yes/no dialog for the ETHPS icon, which has no terminal. True only when the user clicks `yes`; the
 * safe answer (`no`) is the default button. False when no dialog can be shown (no zenity or kdialog on
 * Linux), so a question about something risky is never answered "yes" by itself. `run` is for tests.
 */
export function desktopConfirm(text, yes, no, { run = spawnSync } = {}) {
  const env = { ...process.env, ETHPS_MSG: text, ETHPS_YES: yes, ETHPS_NO: no };
  const opts = { env, encoding: "utf8", windowsHide: true };
  if (IS_MAC) {
    const script = 'display dialog (system attribute "ETHPS_MSG") with title "ETHPS" buttons {(system attribute "ETHPS_NO"), (system attribute "ETHPS_YES")} default button 1 with icon caution';
    const r = run("osascript", ["-e", script], opts);
    return r.status === 0 && String(r.stdout ?? "").trim() === `button returned:${yes}`;
  }
  if (IS_WINDOWS) {
    const script = "Add-Type -AssemblyName PresentationFramework; $r = [System.Windows.MessageBox]::Show($env:ETHPS_MSG, 'ETHPS', 'YesNo', 'Warning', 'No'); if ($r -eq 'Yes') { exit 0 } else { exit 1 }";
    return run("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", script], opts).status === 0;
  }
  if (which("zenity")) {
    return run("zenity", ["--question", "--no-markup", "--title=ETHPS", "--default-cancel", `--text=${text}`, `--ok-label=${yes}`, `--cancel-label=${no}`], opts).status === 0;
  }
  if (which("kdialog")) {
    return run("kdialog", ["--title", "ETHPS", "--warningyesno", text, "--yes-label", yes, "--no-label", no], opts).status === 0;
  }
  return false;
}

export function desktopNotify(text, kind = "info") {
  const env = { ...process.env, ETHPS_MSG: text };
  const quiet = { stdio: "ignore", env };
  const detach = (cmd, args) => {
    try {
      spawn(cmd, args, { ...quiet, detached: true, windowsHide: true }).unref();
    } catch {
      // No such tool.
    }
  };
  if (IS_MAC) {
    const script = kind === "error"
      ? 'display alert "ETHPS" message (system attribute "ETHPS_MSG") as critical'
      : 'display notification (system attribute "ETHPS_MSG") with title "ETHPS"';
    return kind === "error" ? spawnSync("osascript", ["-e", script], quiet) : detach("osascript", ["-e", script]);
  }
  if (IS_WINDOWS) {
    const script = kind === "error"
      ? "Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show($env:ETHPS_MSG, 'ETHPS', 'OK', 'Error')"
      : "Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(8000, 'ETHPS', $env:ETHPS_MSG, 'Info'); Start-Sleep 9; $n.Dispose()";
    const args = ["-NoProfile", "-WindowStyle", "Hidden", "-Command", script];
    return kind === "error" ? spawnSync("powershell", args, quiet) : detach("powershell", args);
  }
  if (kind === "error" && which("zenity")) return spawnSync("zenity", ["--error", "--no-markup", "--title=ETHPS", `--text=${text}`], quiet);
  if (which("notify-send")) {
    // The body may be read as markup by some notification servers.
    const body = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return spawnSync("notify-send", ["--app-name=ETHPS", ...(kind === "error" ? ["--urgency=critical"] : []), "ETHPS", body], quiet);
  }
  // No zenity or notify-send (#330): the icon would otherwise give no sign at all. kdialog (KDE), then the
  // X11 classic xmessage; an error that still has nowhere to go is written where `ethps open` can be read.
  if (which("kdialog")) return detach("kdialog", ["--title", "ETHPS", kind === "error" ? "--error" : "--passivepopup", text, ...(kind === "error" ? [] : ["8"])]);
  if (which("xmessage")) return detach("xmessage", ["-center", "-timeout", kind === "error" ? "0" : "10", `ETHPS: ${text}`]);
  if (kind === "error") {
    try {
      const file = join(homedir(), ".local", "share", "ethps", "last-error.txt");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${new Date().toISOString()}\n${text}\n`);
    } catch {
      // Nowhere to write either.
    }
  }
}
