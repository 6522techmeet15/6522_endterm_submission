/* global process, fetch, AbortSignal */
/**
 * The zkAPI clients ETHPS uses ([model.zkapi]), and whether each answers, for `ethps start`, setup and `ethps zkapi
 * status`. With Tor, routing and the intent judge may each have their own client (#298): every check here covers
 * all of them, compares addresses as the chat server does (agent_core/providers/config.py zkapi_client_key) and
 * never asks a client this computer must not contact directly.
 */

import { URL } from "node:url";
import { readEnv } from "./config.mjs";

const LOOPBACK = ["127.0.0.1", "localhost", "::1"];
/** The local zkAPI test stack (`./ethps zkapi up`, scripts/zkapi-local) runs only on Linux x86-64 with Docker. */
const LOCAL_STACK = process.platform === "linux" && process.arch === "x64";

/** Each kind of call that can have its own client: its setting and how messages name its client. */
export const ZKAPI_LANES = [
  { lane: "chat", setting: "model.zkapi.base_url", name: "The zkAPI client" },
  { lane: "route", setting: "model.zkapi.route_base_url", name: "The zkAPI client for routing" },
  { lane: "judge", setting: "model.zkapi.judge_base_url", name: "The zkAPI client for the intent judge" },
];

/** A client address without a trailing / or /v1: its OpenAI-compatible API is at {base}/v1. */
export function zkapiBase(url) {
  return (url ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/, "").replace(/\/+$/, "");
}

/** Which client an address names: scheme, host (every loopback name as one), port and path. */
function clientKey(url) {
  try {
    const u = new URL(zkapiBase(url));
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = u.port || { "http:": "80", "https:": "443" }[u.protocol] || "";
    return `${u.protocol}//${LOOPBACK.includes(host) ? "loopback" : host}:${port}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return zkapiBase(url);
  }
}

/**
 * The clients ETHPS uses: always base_url's ("chat"), then route_base_url's and judge_base_url's when they name
 * another client. Each as { lane, setting, name, url }, `url` the client's API base ({base}/v1).
 */
export function zkapiClients(settings) {
  const seen = new Set();
  const clients = [];
  for (const entry of ZKAPI_LANES) {
    const base = zkapiBase(settings[entry.setting]);
    if (!base || seen.has(clientKey(base))) continue;
    seen.add(clientKey(base));
    clients.push({ ...entry, url: `${base}/v1` });
  }
  return clients;
}

/** The distinct client API bases (zkapiClients' `url`s). */
export function zkapiClientUrls(settings) {
  return zkapiClients(settings).map((c) => c.url);
}

/**
 * Whether this process may ask the zkAPI client at `baseUrl` itself: not a client on another machine while
 * LLM_PROXY_URL is set, since fetch here cannot use the proxy and would show it this computer's address.
 * The chat server asks it through the proxy instead, and the chat page shows the result.
 */
export function zkapiCheckedHere(baseUrl, env = { ...readEnv(), ...process.env }) {
  let host = "";
  try {
    host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return true; // the fetch then reports it
  }
  return LOOPBACK.includes(host.toLowerCase()) || !env.LLM_PROXY_URL?.trim();
}

function parsed(text) {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return null;
  }
}

/**
 * Each address's last complete answer (its problem, or null). zkapi-clientd builds its /models answer from zkAPI's
 * catalog, fetched over the internet on every call, so it often takes over two seconds while the client itself runs:
 * a check that times out keeps that answer instead of reporting the client as gone.
 */
const answered = new Map();

/**
 * Why the zkAPI client at `baseUrl` is not usable, or null when it answers like an OpenAI-compatible server
 * (`GET {baseUrl}/models` returns JSON with a `data` list), or when it is not asked from here (zkapiCheckedHere).
 * A check that times out gives the address's last complete answer (`answered`); with none yet, it does not answer.
 * With `fallback = "local"` a client that is down or wrong otherwise shows only as a slow answer from the local model (#200).
 */
export async function zkapiClientProblem(baseUrl, env) {
  if (!zkapiCheckedHere(baseUrl, env)) return null;
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: "Bearer zkapi" }, signal: AbortSignal.timeout(2000) });
  } catch (error) {
    if (error?.name === "TimeoutError" && answered.has(url)) return answered.get(url);
    return `Nothing answers at ${baseUrl}. Start zkapi-clientd${LOCAL_STACK ? " (the local test stack: ./ethps zkapi up; it is gone after a reboot)" : ""}, or set its address in ethps.local.toml ([model.zkapi]) to where it listens.`;
  }
  const body = response.ok ? parsed(await response.text().catch(() => "")) : null;
  const problem = Array.isArray(body?.data)
    ? null
    : `Something answers at ${baseUrl}, but not like an OpenAI-compatible server (GET /models gave ${response.ok ? "something that is not a model list" : `status ${response.status}`}). Another program may use this port. Check [model.zkapi] in ethps.local.toml.`;
  answered.set(url, problem);
  return problem;
}

/**
 * Each client ETHPS uses, checked: { ...zkapiClients' entry, asked, problem }. `asked` false: not contacted from
 * here (zkapiCheckedHere), so `problem` is null without meaning it answers.
 */
export async function checkZkapiClients(settings, env) {
  return Promise.all(
    zkapiClients(settings).map(async (client) => {
      const asked = zkapiCheckedHere(client.url, env);
      return { ...client, asked, problem: asked ? await zkapiClientProblem(client.url, env) : null };
    }),
  );
}

/** The first client that does not answer, as "<its name> (<its setting>): <problem>", or null. */
export async function zkapiClientsProblem(settings, env) {
  const failing = (await checkZkapiClients(settings, env)).find((c) => c.problem);
  if (!failing) return null;
  return failing.lane === "chat" ? failing.problem : `${failing.name} (${failing.setting}): ${failing.problem}`;
}
