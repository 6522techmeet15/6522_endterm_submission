#!/usr/bin/env node
/* global console, fetch, URL, setTimeout */
/**
 * Runs tests/e2e/chat.e2e.test.ts against real services with the scripted model (#106):
 * Anvil, tests/e2e/scripted-model.mjs, and the real chat server (packages/agent) pointed at it.
 * Stops everything when the test ends. CI runs it; locally: `pnpm test:e2e:scripted`.
 *
 * Needs anvil and uv on PATH (ANVIL=<path> to use another anvil). The chat server's and Anvil's ports
 * come from ethps.toml ([ports]); the scripted model uses 8090. A port that is already taken stops the
 * run before anything starts, so it never tests against some other program.
 * To test with a real model instead, start the services yourself and run `pnpm test:e2e`.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { ANVIL_CHAIN_ID, anvilArgs, anvilRpcUrl } from "../../packages/shared/config/local-chain.mjs";
import { loadSettings } from "../../packages/shared/config/settings.mjs";
import { startScriptedModel } from "./scripted-model.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const HOST = "127.0.0.1";
const SETTINGS = loadSettings({ env: {}, ignoreLocal: true });
const ANVIL_PORT = SETTINGS["ports.anvil"];
const MODEL_PORT = 8090;
const CHAT_PORT = SETTINGS["ports.chat_server"];
const READY_TIMEOUT_MS = 120_000;

const children = [];
let stopping = false;

function start(label, cmd, args, { isTest = false, ...options } = {}) {
  const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"], ...options });
  child.on("error", (error) => {
    console.error(`${label} could not start (${error.code ?? error.message}). Install it or put it on PATH, then run this again.`);
    stopAll(1);
  });
  // A service that stops before the test is done takes the run down with it, with its exit code.
  if (!isTest) {
    child.on("exit", (code, signal) => {
      if (stopping) return;
      console.error(`${label} stopped (${signal ?? `exit code ${code}`}) before the test finished. Check its output above.`);
      stopAll(1);
    });
  }
  children.push(child);
  return child;
}

function stopAll(code) {
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  process.exit(code);
}

function portTaken(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: HOST, port });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

async function waitFor(label, check) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error(`${label} did not become ready within ${READY_TIMEOUT_MS / 1000} s. Check its output above.`);
  stopAll(1);
}

for (const [name, port] of [["Anvil", ANVIL_PORT], ["the scripted model", MODEL_PORT], ["the chat server", CHAT_PORT]]) {
  if (await portTaken(port)) {
    console.error(`Port ${port} (for ${name}) is already in use. Stop the program using it, then run this again.`);
    process.exit(1);
  }
}

process.on("SIGINT", () => stopAll(130));
process.on("SIGTERM", () => stopAll(143));

const token = randomBytes(24).toString("hex");
const model = await startScriptedModel(MODEL_PORT, HOST);
model.unref();
start("anvil", process.env.ANVIL || "anvil", [...anvilArgs(ANVIL_PORT, null), "--silent"]);
start("uv (the chat server)", "uv", ["run", "--locked", "python", "server.py"], {
  cwd: `${ROOT}packages/agent`,
  env: {
    ...process.env,
    ETHPS_IGNORE_LOCAL_SETTINGS: "1",
    CHAT_TOKEN: token,
    LLM_PROVIDER: "ollama", // the [model.local] settings below: a running server
    LOCAL_MODEL_BASE_URL: `http://${HOST}:${MODEL_PORT}`,
    LOCAL_MODEL_NAME: "scripted",
    LOCAL_MODEL_API: "openai",
  },
});

await waitFor("Anvil", async () => {
  const res = await fetch(anvilRpcUrl(ANVIL_PORT), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  });
  return ((await res.json()).result ?? "") === `0x${ANVIL_CHAIN_ID.toString(16)}`;
});
await waitFor("The chat server", async () => (await fetch(`http://${HOST}:${CHAT_PORT}/health`, { headers: { "X-Chat-Token": token } })).ok);

const test = start("pnpm (vitest)", "pnpm", ["exec", "vitest", "run", "tests/e2e/chat.e2e.test.ts"], {
  isTest: true,
  env: { ...process.env, CHAT_E2E: "1", CHAT_TOKEN: token, CHAIN_RPC_URL: anvilRpcUrl(ANVIL_PORT) },
});
test.on("exit", (code) => stopAll(code ?? 1));
