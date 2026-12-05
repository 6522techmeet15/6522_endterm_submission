/**
 * What to install for the way someone wants to use ETHPS. Pure functions, no I/O: tested in plan.test.ts.
 *
 * A profile is the user's answers to `ethps setup`, saved in .ethps-local/profile.json (gitignored) so
 * `start`, `update` and `doctor` know what this computer uses:
 *
 *   uses     where the assistant runs: "claude" (Claude Code), "codex", "desktop" (Claude Desktop) and/or
 *            "chat" (the app's own chat page, which needs a model)
 *   network  "sepolia" (public testnet), "anvil" (local chain), or another network listed in
 *            packages/contracts/networks/networks.json
 *   model    chat only: "ollama" (local), "openrouter", "anthropic", "openai" or "gemini" (hosted), or "zkapi" (hosted through
 *            the zkAPI client on this computer; the optional local stand-in needs Ollama set up by hand)
 *   documents chat only: true to run the document reader (checks links and PDFs). Always true for a new setup
 *            (#512); false only in a profile saved before, until the user turns it on
 */

import { readFileSync } from "node:fs";
import { URL } from "node:url";

export const USES = ["claude", "codex", "desktop", "chat"];
/** Every network in packages/contracts/networks/networks.json (read once; the one file the app reads too). */
export const NETWORKS = Object.keys(
  JSON.parse(readFileSync(new URL("../../packages/contracts/networks/networks.json", import.meta.url), "utf8")).networks,
);
/** Networks whose payments the page's light client (Helios) double-checks (networks.json `lightClient`). */
const LIGHT_CLIENT_NETWORKS = Object.entries(
  JSON.parse(readFileSync(new URL("../../packages/contracts/networks/networks.json", import.meta.url), "utf8")).networks,
)
  .filter(([, n]) => n.lightClient)
  .map(([key]) => key);
/** Every model choice, in the order every setup path shows them (the terminal, the setup page, Settings > System). */
export const MODELS = ["ollama", "openrouter", "anthropic", "openai", "gemini", "zkapi"];

/**
 * Models that need Ollama: the local one only. zkapi does not, since its fallback is "none" by default (#200):
 * a user who sets [model.zkapi] fallback = "local" installs Ollama themselves, and `ethps start` warns when
 * it is not running (a profile cannot know the setting: it is read after setup has installed the packages).
 */
const usesOllama = (model) => model === "ollama";
/** The uses whose assistant reaches the wallet through the MCP server. */
export const MCP_USES = ["claude", "codex", "desktop"];

export const USE_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  desktop: "Claude Desktop",
  chat: "the app's own chat page",
};

/**
 * The checked profile, or a list of problems. `raw` comes from flags, answers or the saved file.
 * Chat-only fields are dropped when chat is not used.
 */
export function normalizeProfile(raw) {
  const problems = [];
  const uses = [...new Set((Array.isArray(raw?.uses) ? raw.uses : String(raw?.uses ?? "").split(",")).map((u) => String(u).trim().toLowerCase()).filter(Boolean))];
  if (uses.length === 0) problems.push(`Choose at least one way to use ETHPS with --use: ${USES.join(", ")}.`);
  for (const u of uses) if (!USES.includes(u)) problems.push(`"${u}" is not a way to use ETHPS. Use one or more of: ${USES.join(", ")}.`);
  const network = String(raw?.network ?? "sepolia").trim().toLowerCase();
  if (!NETWORKS.includes(network)) problems.push(`"${network}" is not a network ETHPS supports. Use one of: ${NETWORKS.join(", ")}.`);
  const profile = { version: 1, uses: uses.filter((u) => USES.includes(u)).sort((a, b) => USES.indexOf(a) - USES.indexOf(b)), network };
  if (profile.uses.includes("chat")) {
    const model = String(raw?.model ?? "ollama").trim().toLowerCase();
    if (!MODELS.includes(model)) problems.push(`"${model}" is not a model choice. Use one of: ${MODELS.join(", ")}.`);
    profile.model = model;
    // A model already on this computer (#464), as Ollama names it. Empty: the saved or default one.
    const localModel = String(raw?.localModel ?? "").trim();
    if (model === "ollama" && localModel) {
      if (/^[a-z0-9][a-z0-9._/-]*(:[a-z0-9._-]+)?$/i.test(localModel) && localModel.length <= 200) profile.localModel = localModel;
      else problems.push(`"${localModel}" is not an Ollama model name.`);
    }
    // The document reader is not a choice (#512): on unless a profile saved before it was says false.
    profile.documents = raw?.documents === undefined || raw?.documents === true || raw?.documents === "true" || raw?.documents === "yes";
  }
  return problems.length ? { ok: false, problems } : { ok: true, profile };
}

/**
 * True when the profile runs the chat server: for the chat page, and for an assistant (Claude Code, Codex,
 * Claude Desktop) on a network the wallet page reads through the chat server's relay (/rpc, and the light
 * client's nodes). Only a local Anvil chain is read directly. The wallet server starts it then (#466).
 */
export function needsChatServer(profile) {
  const uses = new Set(profile?.uses ?? []);
  return uses.has("chat") || (MCP_USES.some((u) => uses.has(u)) && profile?.network !== "anvil");
}

/**
 * The components a profile needs, in install order. Each id is implemented in components.mjs.
 * Nothing here is installed for a choice the user did not make.
 */
export function componentsFor(profile, { download = false } = {}) {
  const uses = new Set(profile.uses);
  const chat = uses.has("chat");
  // A download installs its packages only into the installed copy, which is what runs (#330): installing them
  // in the unpacked folder too (often Downloads) doubled the time and left hundreds of MB behind.
  // git: only a clone needs it (ethps update pulls with it). A download has none, and on a Mac without the
  // developer tools even asking git for its version opens Apple's install dialog.
  const list = download ? ["disk-space", "node", "pnpm"] : ["disk-space", "git", "node", "pnpm", "js-deps"];
  // Before any download: the chat server's Python packages (onnxruntime) and Ollama need macOS 14 or later,
  // so an older Mac learns it now instead of after Node, pnpm and the JS packages (os-version in components.mjs).
  if (needsChatServer(profile)) list.splice(1, 0, "os-version");
  if (profile.network === "anvil") list.push("foundry");
  if (chat) {
    // chat-models first: an installer's models need gh, so a missing gh shows before uv, Python and a local model.
    list.push("chat-models", "uv", ...(download ? [] : ["python-deps"]), "chat-tokens");
    // zkapi: its client is the model (no key here: the client pays), and no Ollama unless fallback = "local".
    if (profile.model === "zkapi") list.push("zkapi-client");
    else if (usesOllama(profile.model)) list.push("ollama", "ollama-model");
    else list.push(`api-key-${profile.model}`);
    if (profile.documents && !download) list.push("document-reader");
  } else if (needsChatServer(profile)) {
    // Only the relay: no guard models (they check chat messages) and no model.
    list.push("uv", ...(download ? [] : ["python-deps"]), "chat-tokens");
  }
  list.push("settings");
  // Only a warning when they can't be reached: a network without a light client skips it (#326).
  if (LIGHT_CLIENT_NETWORKS.includes(profile.network)) list.push("light-client-nodes");
  // MCP clients run a read-only installed copy, not this folder, so an assistant cannot edit its checks (#67).
  // A download (an unpacked release, #163) is installed whatever it is used for: it is not meant to run from there.
  if (download || MCP_USES.some((u) => uses.has(u))) list.push("installed-copy");
  if (uses.has("claude")) list.push("claude-deny", "mcp-claude");
  if (uses.has("codex")) list.push("mcp-codex");
  if (uses.has("desktop")) list.push("mcp-desktop");
  // The icon starts the chat page; it runs the installed copy when there is one, so it comes after it.
  if (chat) list.push("shortcuts");
  list.push("metamask");
  return list;
}

/**
 * What `ethps start` runs for a profile, in start order. MCP clients start the wallet page themselves.
 * `zkapiClient`: the zkAPI client ETHPS installs is ready to run (zkapi-client.mjs clientReady: installed, and
 * its password saved). Without it the zkapi model uses whatever client [model.zkapi] base_url names.
 */
export function servicesFor(profile, { zkapiClient = false } = {}) {
  if (!profile.uses.includes("chat")) return [];
  const list = [];
  if (usesOllama(profile.model)) list.push("ollama");
  if (profile.model === "zkapi" && zkapiClient) list.push("zkapi-client");
  if (profile.network === "anvil") list.push("anvil");
  list.push("chat-server");
  if (profile.documents) list.push("document-reader");
  list.push("web");
  return list;
}

/**
 * What `ethps update` must redo after these files changed (paths from `git diff --name-only`).
 * Returns { steps, notes }: steps are component ids to run again, notes are things to tell the user.
 */
export function updateStepsFor(changedFiles, profile) {
  const changed = (test) => changedFiles.some(test);
  const uses = new Set(profile?.uses ?? []);
  const chat = uses.has("chat");
  const steps = [];
  const notes = [];
  if (changed((f) => f === "pnpm-lock.yaml" || f === "package.json" || /(^|\/)package\.json$/.test(f))) steps.push("js-deps");
  if (needsChatServer(profile) && changed((f) => /^packages\/agent\/(uv\.lock|pyproject\.toml)$/.test(f))) steps.push("python-deps");
  if (chat && profile?.documents && changed((f) => /^packages\/security\/document_reader\/(uv\.lock|pyproject\.toml|Dockerfile|reader\/wasm\.py|reader\/documents\/ocr\.py|scripts\/install_wasm_runtime\.py)$/.test(f))) {
    steps.push("document-reader");
  }
  if (chat && changed((f) => f === "scripts/setup-reader.mjs")) {
    notes.push("The intent reader (Gemma) was removed (decision 40), so ./ethps no longer sets it up. Its downloads in .ethps-local/ can be deleted.");
  }
  const mcp = MCP_USES.filter((u) => uses.has(u));
  // Any change makes a new installed copy, and every MCP client is pointed at it.
  if (mcp.length && changedFiles.length) steps.push("installed-copy", ...mcp.map((u) => `mcp-${u}`), ...(chat ? ["shortcuts"] : []));
  if (changed((f) => f === ".env.example" || f === "ethps.toml")) {
    notes.push("The settings files changed. Compare .env.example (and ethps.toml, if present) with your own, or run ./ethps doctor.");
  }
  if (profile?.network === "anvil" && changed((f) => f.startsWith("fixtures/") || f === "scripts/chain/deploy-test-token.sh")) {
    notes.push("The local chain's test contracts changed. For a fresh chain, delete the .anvil folder and clear MetaMask's activity data (Settings, Advanced).");
  }
  // MCP clients run only the TypeScript side: the MCP server and the wallet page it serves.
  const mcpCode = (f) => /^(apps\/(mcp|web)|packages\/(core|shared|adapters|contracts))\//.test(f) || (/^packages\/agent\//.test(f) && /\.(ts|json)$/.test(f));
  if (mcp.length && changed(mcpCode)) {
    notes.push(`Restart ${mcp.map((u) => USE_LABELS[u]).join(" and ")} (or type /reload-plugins in Claude Code) to use the new version.`);
  }
  if (chat && changed((f) => f.startsWith("apps/") || f.startsWith("packages/"))) {
    notes.push("If ./ethps start is running, stop it (Ctrl+C) and start it again to use the new version.");
  }
  return { steps: [...new Set(steps)], notes };
}
