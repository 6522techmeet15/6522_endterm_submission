/* global process */
/**
 * What `ethps start` leaves on disk while it runs, and nothing else (#161):
 *
 *   run.json   the running instance: the supervisor's PID, the page's address, each service's port and
 *              PID. Written at start, removed on a clean stop. `ethps status` and `ethps stop` read it.
 *   ethps.log  start and stop events only: time, event, service, port, PID, exit code. Built from a fixed
 *              list of events and fields, so the services' own output (chat text, addresses, amounts,
 *              transactions, model calls) can never reach it. That output goes to the terminal in the
 *              foreground and stays in memory in the background (start.mjs), and is never saved.
 *
 * Both live in the data folder (PATHS.data in config.mjs), so moving user data out of the repo (#67) is a
 * change in one place.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PATHS } from "./config.mjs";
import { IS_WINDOWS } from "./system.mjs";

/* ------------------------------------------------------------------ run.json */

export const STATE_VERSION = 1;

/** The running instance, or null when there is none (or the file can't be read). */
export function readState(path = PATHS.state) {
  try {
    const state = JSON.parse(readFileSync(path, "utf8"));
    return state?.version === STATE_VERSION && Number.isInteger(state.supervisor?.pid) ? state : null;
  } catch {
    return null;
  }
}

export function writeState(state, path = PATHS.state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...state, version: STATE_VERSION }, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Removes run.json, but only when it still belongs to `pid` (a newer instance may have written it). */
export function clearState(pid, path = PATHS.state) {
  const state = readState(path);
  if (state && pid !== undefined && state.supervisor.pid !== pid) return;
  rmSync(path, { force: true });
}

/* ------------------------------------------------------------------ ethps.log */

/** The events ethps.log may contain. */
export const EVENTS = new Set([
  "start", // ethps start began (field: mode)
  "starting", // a service was launched
  "healthy", // a service answers as itself
  "reused", // an ETHPS service already running on its port is used, not started
  "port-fallback", // its [ports] port was taken; started on another
  "not-found", // its program is missing
  "timeout", // it did not answer within the time limit
  "exited", // it stopped on its own
  "running", // every service is ready
  "restarting", // a service is restarted after a change in Settings > System
  "stopping", // ethps is stopping what it started
  "stopped", // everything it started has stopped
  "stop-requested", // ethps stop was run
  "stale-cleaned", // a run.json left by a crashed instance was cleaned up
  "control-failed", // the control server could not listen, so Settings > System is not available (#353)
  "change-failed", // a change asked for in Settings > System threw (#353)
]);

/** The fields an event may carry, each with the only values it accepts. */
const FIELDS = {
  service: (v) => typeof v === "string" && /^[a-z][a-z-]{0,24}$/.test(v),
  mode: (v) => v === "foreground" || v === "background",
  port: (v) => Number.isInteger(v) && v > 0 && v < 65536,
  pid: (v) => Number.isInteger(v) && v > 0,
  code: (v) => v === null || Number.isInteger(v),
  signal: (v) => typeof v === "string" && /^SIG[A-Z0-9]{1,10}$/.test(v),
  change: (v) => typeof v === "string" && /^[a-z][a-z-]{0,24}$/.test(v), // the Settings > System job's name
  error: (v) => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(v), // an error's code or class name, never its message
};

/** ethps.log is moved to ethps.log.1 once it reaches this size; there is never more than one old file. */
export const LOG_MAX_BYTES = 256 * 1024;

/** One log line: `<ISO time> <event> key=value…`. Unknown events, fields and values are dropped, never written. */
export function formatEvent(event, fields = {}, now = new Date()) {
  if (!EVENTS.has(event)) return null;
  const parts = [now.toISOString(), event];
  for (const [key, check] of Object.entries(FIELDS)) {
    if (key in fields && check(fields[key])) parts.push(`${key}=${fields[key]}`);
  }
  return parts.join(" ");
}

/** Appends a start/stop event to ethps.log. Never throws: a full disk must not stop ETHPS. */
export function logEvent(event, fields = {}, path = PATHS.log) {
  const line = formatEvent(event, fields);
  if (!line) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    try {
      if (statSync(path).size >= LOG_MAX_BYTES) renameSync(path, `${path}.1`);
    } catch {
      // No log yet.
    }
    appendFileSync(path, `${line}\n`);
  } catch {
    // The log is a convenience only.
  }
}

/** The last `count` lines of ethps.log (start/stop events only), oldest first. */
export function recentEvents(count = 50, path = PATHS.log) {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).slice(-count);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ processes */

/** True while a process with this PID exists (EPERM: it exists, it's another user's). */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** A process's command line, or null when it can't be read. */
export function commandLineOf(pid) {
  const r = IS_WINDOWS
    ? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", timeout: 10_000 })
    : spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 10_000 });
  const out = (r.stdout ?? "").trim();
  return r.status === 0 && out ? out : null;
}

/**
 * True when run.json's supervisor is still the ETHPS process that wrote it. A PID can be reused by an
 * unrelated program after a crash, and that program must never be signalled: when its command line can be
 * read, it must be this command's.
 */
export function supervisorAlive(state, readCommandLine = commandLineOf) {
  if (!state || !processAlive(state.supervisor.pid)) return false;
  const cmd = readCommandLine(state.supervisor.pid);
  return cmd === null || /ethps[\\/]cli\.mjs/.test(cmd);
}
