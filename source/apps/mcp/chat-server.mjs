/* global process, setTimeout */
/**
 * The chat server for the wallet page that Claude Code, Codex and Claude Desktop open (#466).
 *
 * On a network other than a local Anvil chain, the page reads the chain through the chat server: its relay
 * (/rpc) is the second node every payment read is checked against, and the light client reaches its nodes
 * through it (/light). A user who only talks to an assistant never runs `ethps start`, so the MCP server
 * starts the chat server itself on the first wallet call, as it starts Anvil, and stops it when it stops.
 * A chat server that is already running with this .env's token (`ethps start`) is used instead.
 *
 * It runs from this copy's packages/agent with the Python environment setup installed there
 * (needsChatServer in scripts/ethps/plan.mjs). It is given the wallet page's addresses as allowed origins,
 * since the chat page's are the only ones in web.origins by default. Its output goes nowhere: stdout is
 * the MCP channel.
 *
 * Plain JavaScript with Node built-ins only, so server.ts (type stripping) can import it. Types: chat-server.d.mts.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { get } from "node:http";
import { delimiter, join } from "node:path";

const START_WAIT_MS = 90_000;
const PROBE_TIMEOUT_MS = 2_000;
const TOKEN_HEADER = "X-Chat-Token";

export const PYTHON_MISSING_MESSAGE =
  "ETHPS could not start its connection to the network, because the Python packages it needs are not installed, so nothing was checked or sent. Run ./ethps setup in the ETHPS folder, then ask again.";
export const UV_MISSING_MESSAGE =
  "ETHPS could not start its connection to the network, because uv (which runs it) was not found, so nothing was checked or sent. Run ./ethps setup in the ETHPS folder, then ask again.";
export const TOKEN_MISSING_MESSAGE =
  "ETHPS could not start its connection to the network, because its access token is not set in .env, so nothing was checked or sent. Run ./ethps setup in the ETHPS folder, then ask again.";
export const START_FAILED_MESSAGE =
  "ETHPS could not start its connection to the network, so nothing was checked or sent. Ask again; if it keeps happening, run ./ethps doctor in the ETHPS folder.";

export function chatPortTakenMessage(ports) {
  return `ETHPS could not start its connection to the network, because other programs use ports ${ports.join(", ")}, so nothing was checked or sent. Close one of them, or set other ports in ethps.local.toml ([ports] chat_server, [fallback_ports] chat_server), then ask again.`;
}

/**
 * Asks the port's /health with the token: "ours" (our chat server, this token), "none" (nothing listens) or
 * "other". A new connection each time (no keep-alive): a kept one to a server that has since stopped would
 * fail as "closed", which reads as another program.
 */
export function probeChatServer(port, token) {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path: "/health", headers: { [TOKEN_HEADER]: token }, agent: false, timeout: PROBE_TIMEOUT_MS }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        let status;
        try {
          status = JSON.parse(body)?.status;
        } catch {
          status = undefined;
        }
        resolve(res.statusCode === 200 && status === "ok" ? "ours" : "other");
      });
      res.on("error", () => resolve("other"));
    });
    // Refused: nothing listens. A timeout or anything else: something is there that is not ours.
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolve(error?.code === "ECONNREFUSED" ? "none" : "other"));
  });
}

/** ETHPS_ALLOWED_ORIGINS for a chat server the wallet page calls: web.origins and each port the page may take. */
export function allowedOrigins(webOrigins, pagePorts) {
  const page = pagePorts.flatMap((p) => [`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
  return [...new Set([...webOrigins, ...page])].join(",");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ChatServer {
  #options;
  #probe;
  #port;
  /** Set once a chat server answered on #port: the wallet page is built for that port, so it stays there. */
  #settled = false;
  #child = null;
  #ready = null;

  /**
   * `ports`: ports.chat_server, then fallback_ports.chat_server. `token`: CHAT_TOKEN. `root`: this copy (the
   * server runs in <root>/packages/agent). `webOrigins`: web.origins. `pagePorts`: the ports the wallet page
   * may take. `pathDirs`: put first on PATH, so the uv ETHPS installed is found. Tests: `command`, `probe`,
   * `startWaitMs`.
   */
  constructor(options) {
    this.#options = options;
    this.#port = options.ports[0] ?? 0;
    this.#probe = options.probe ?? ((port) => probeChatServer(port, options.token));
  }

  /** The chat server's port: the one it answered on, or the first to try. */
  get port() {
    return this.#port;
  }

  /** true while a chat server started here is running. */
  get owned() {
    return this.#child !== null;
  }

  /** null once a chat server answers; otherwise the message for the user. A failure is retried on the next call. */
  ensure() {
    this.#ready ??= this.#start().then((message) => {
      if (message !== null) this.#ready = null;
      return message;
    });
    return this.#ready;
  }

  /** Stops the chat server started here, if any. One that was already running is left alone. */
  stop() {
    const child = this.#child;
    this.#child = null;
    child?.kill();
  }

  async #start() {
    if (this.#options.token.length < 16) return TOKEN_MISSING_MESSAGE;
    const ports = this.#settled ? [this.#port] : this.#options.ports;
    for (const port of ports) {
      const state = await this.#probe(port);
      if (state === "other") continue;
      this.#port = port;
      if (state === "none") {
        const failed = await this.#launch();
        if (failed !== null) return failed;
      }
      this.#settled = true;
      if (port !== ports[0]) this.#options.log?.(`port ${ports[0]} is used by another program, so the chat server is on ${port}`);
      return null;
    }
    return chatPortTakenMessage(ports);
  }

  async #launch() {
    const { root, command, pathDirs = [], webOrigins, pagePorts, token, log } = this.#options;
    const cwd = join(root, "packages", "agent");
    if (!command && !existsSync(join(cwd, ".venv"))) return PYTHON_MISSING_MESSAGE;
    // --no-dev: an installed copy has no test packages, and `uv run` would otherwise add them (#330).
    const [cmd, ...args] = command ?? ["uv", "run", "--locked", "--no-dev", "python", "server.py"];
    const env = {
      ...process.env,
      PATH: [...pathDirs, process.env.PATH ?? ""].filter(Boolean).join(delimiter),
      ETHPS_CHAT_PORT: String(this.#port),
      ETHPS_ALLOWED_ORIGINS: allowedOrigins(webOrigins, pagePorts),
      CHAT_TOKEN: token,
    };
    const child = spawn(cmd, args, { cwd, env, stdio: "ignore", windowsHide: true });
    this.#child = child;
    let failure = null;
    child.once("error", (error) => {
      failure = error?.code === "ENOENT" ? UV_MISSING_MESSAGE : START_FAILED_MESSAGE;
    });
    child.once("exit", () => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#ready = null; // the next tool call starts a new one
    });
    const deadline = Date.now() + (this.#options.startWaitMs ?? START_WAIT_MS);
    for (;;) {
      await sleep(250);
      if (failure !== null || child.exitCode !== null) {
        this.stop();
        return failure ?? START_FAILED_MESSAGE;
      }
      const state = await this.#probe(this.#port);
      if (state === "ours") {
        log?.(`started the chat server on port ${this.#port}`);
        return null;
      }
      if (Date.now() > deadline) {
        this.stop();
        return START_FAILED_MESSAGE;
      }
    }
  }
}
