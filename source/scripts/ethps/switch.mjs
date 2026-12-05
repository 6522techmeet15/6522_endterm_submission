/* global console */
/**
 * `ethps model` and `ethps network` (#162): change one choice without redoing the whole setup.
 *
 * Each installs only what the new choice needs (an Ollama model, an API key, Foundry), writes the choice
 * where the servers read it (ethps.local.toml, as `ethps setup` does), saves the profile and restarts a
 * background instance so it takes effect. The plan* functions are pure (tested in switch.test.ts); the
 * apply* functions do the work without printing a restart, so the System page (#166) can call them too.
 */
import { DEFAULT_LOCAL_MODEL, DEFAULT_OPENROUTER_MODEL, isOpenAiModel, readChoice, writeChoices, writeProfile } from "./config.mjs";
import { COMPONENTS, evaluate, installMissing } from "./components.mjs";
import { componentsFor, MCP_USES, MODELS, NETWORKS, normalizeProfile, USE_LABELS } from "./plan.mjs";
import { NOT_ON_WINDOWS, onWindows } from "./zkapi-client.mjs";

/** Shown next to each model choice. */
export const MODEL_LABELS = {
  ollama: "local, with Ollama: private, nothing leaves this computer",
  openrouter: "OpenRouter: hosted, needs an API key, prompts leave this computer",
  anthropic: "Anthropic (Claude): hosted, needs an API key, prompts leave this computer",
  openai: "OpenAI (GPT): hosted, needs an API key, prompts leave this computer",
  gemini: "Google Gemini: hosted, needs an API key (Google AI Studio), prompts leave this computer",
  zkapi: "zkAPI: OpenRouter paid privately from a Sepolia test-ETH deposit, by the zkAPI client ETHPS runs (where it has a build; elsewhere a client you run)",
};

/** The model ids a choice accepts: an Ollama tag, an OpenRouter id (vendor/model), or an Anthropic id (no slash). */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const hosted = (provider) => provider === "openrouter" || provider === "zkapi";

/**
 * What switching the model writes: { ok: true, choices } or { ok: false, problems }.
 * `current` is the model id set now (readChoice("model")), kept when it suits the new provider.
 */
export function planModel(provider, name, current = "", windows = onWindows()) {
  const p = String(provider ?? "").trim().toLowerCase();
  if (p === "zkapi" && windows) return { ok: false, problems: [NOT_ON_WINDOWS] };
  if (p === "claude_cli") return { ok: false, problems: ["claude_cli is for developer testing only, so ethps does not switch to it. Set it in ethps.local.toml by hand if you need it."] };
  if (!MODELS.includes(p)) return { ok: false, problems: [`"${provider}" is not a model choice. Use one of: ${MODELS.join(", ")}.`] };
  const n = name === undefined || name === true ? undefined : String(name).trim();
  if (n !== undefined && !NAME.test(n)) return { ok: false, problems: [`"${n}" does not look like a model id (letters, digits and . _ : / - only).`] };
  if (p === "ollama") return { ok: true, choices: { provider: p, ...(n ? { localModel: n } : {}) } };
  if (hosted(p)) {
    if (n && !n.includes("/")) return { ok: false, problems: [`${p} needs an OpenRouter model id like ${DEFAULT_OPENROUTER_MODEL} (vendor/model).`] };
    return { ok: true, choices: { provider: p, model: n || (current.includes("/") ? current : DEFAULT_OPENROUTER_MODEL) } };
  }
  // gemini: Google's own ids (gemini-…); empty = the chat server's default.
  if (p === "gemini") {
    if (n && !n.startsWith("gemini")) return { ok: false, problems: [`gemini takes a Gemini model id like gemini-flash-lite-latest, not ${n}.`] };
    return { ok: true, choices: { provider: p, model: n ?? (current.startsWith("gemini") ? current : "") } };
  }
  // openai: OpenAI's own ids (no slash); empty = the chat server's default. The current id is kept only when it is
  // already an OpenAI one (gpt-…, or o1, o3 and the like), never another company's.
  if (p === "openai") {
    if (n?.includes("/")) return { ok: false, problems: [`openai takes an OpenAI model id like gpt-6-luna, not an OpenRouter id (${n}).`] };
    return { ok: true, choices: { provider: p, model: n ?? (isOpenAiModel(current) ? current : "") } };
  }
  // anthropic: its own ids have no slash; empty = the chat server's default.
  if (n?.includes("/")) return { ok: false, problems: [`anthropic takes an Anthropic model id like claude-haiku-5-5, not an OpenRouter id (${n}).`] };
  return { ok: true, choices: { provider: p, model: n ?? (current && !current.includes("/") ? current : "") } };
}

/** The profile after switching the model, or { ok: false, problems } when the chat page is not set up. */
export function planProfile(profile, change) {
  if ((change.model !== undefined || change.documents !== undefined) && !profile.uses.includes("chat")) {
    const clients = profile.uses.map((u) => USE_LABELS[u]).join(" and ");
    return {
      ok: false,
      problems: [`The model is used only by the app's own chat page, which your setup doesn't include. ${clients} use their own model. To add the chat page, run ./ethps setup.`],
    };
  }
  return normalizeProfile({ ...profile, ...change });
}

/** The model in use now: { provider, name }. */
export function currentModel() {
  const provider = readChoice("provider") || "ollama";
  const name = provider === "ollama" ? readChoice("localModel") || DEFAULT_LOCAL_MODEL : readChoice("model") || "";
  return { provider, name };
}

/**
 * The evaluated steps a switch installs: what is missing, without the saved choices (written after), MetaMask
 * (only the user can add it) and the MCP clients unless `withMcp`. Optional steps are left to setup, except the zkAPI
 * client: it is the zkapi model itself (`./ethps model zkapi` used to switch without it). Its step is optional only
 * so that a missing build, gh or password is a note rather than a failure: installMissing goes on after it.
 */
export function stepsToInstall(rows, { withMcp = false } = {}) {
  return rows.filter((r) => !r.status.ok && r.id !== "settings" && (withMcp || !r.id.startsWith("mcp-")) && r.id !== "metamask" && (!r.c.optional || r.id === "zkapi-client"));
}

/**
 * Installs what `next` needs that this computer lacks, then saves `choices` and the profile. Returns
 * { ok, problems? }. Nothing is saved when an install fails, so the servers keep a working choice.
 * `ctx`: { yes, interactive } as for setup, plus the page's { onStep, onPlan, cancel, page } (#327).
 */
async function apply(next, choices, ctx, what) {
  const before = { localModel: readChoice("localModel") };
  // The Ollama model step downloads the model named in the choices, so that one is set first (and undone on failure).
  if (choices.localModel) writeChoices({ localModel: choices.localModel });
  const rows = await evaluate(componentsFor(next), { ...ctx, profile: next });
  const todo = stepsToInstall(rows, ctx);
  if (todo.length) console.log(`Setting up what ${what} needs:`);
  ctx.onPlan?.(todo); // the page lists the steps before they run (#327)
  if (!(await installMissing(todo, { ...ctx, profile: next }))) {
    if (choices.localModel) writeChoices({ localModel: before.localModel ?? DEFAULT_LOCAL_MODEL });
    return { ok: false, problems: ["Nothing was changed: the step above did not finish."] };
  }
  writeChoices(choices);
  writeProfile(next);
  return { ok: true };
}

/** Switches the chat model. `profile` is the saved, checked profile. */
export async function applyModel(profile, provider, name, ctx) {
  const plan = planModel(provider, name, readChoice("model") ?? "");
  if (!plan.ok) return plan;
  const next = planProfile(profile, { model: plan.choices.provider });
  if (!next.ok) return next;
  return apply(next.profile, plan.choices, ctx, `the ${plan.choices.provider} model`);
}

/** Switches the network (the page, the chat server and the MCP wallet page all read it). */
export async function applyNetwork(profile, network, ctx) {
  const next = planProfile(profile, { network: String(network ?? "").trim().toLowerCase() });
  if (!next.ok) return next;
  return apply(next.profile, { network: next.profile.network }, ctx, `the ${next.profile.network} network`);
}

/**
 * Changing the ways ETHPS is used (#327): which assistants (Claude Code, Codex, Claude Desktop) reach the
 * wallet, and turning on the document reader for a profile saved without it (it can't be turned off, #512). Returns { ok, profile, added, removed } or
 * { ok: false, problems }. `fromPage`: asked from the chat page itself, which cannot remove itself.
 */
export function planUses(profile, { uses, documents } = {}, { fromPage = false } = {}) {
  const wanted = uses === undefined ? profile.uses : uses;
  if (fromPage && profile.uses.includes("chat") && Array.isArray(wanted) && !wanted.includes("chat")) {
    return { ok: false, problems: ["The chat page can't be turned off from inside it. Run ./ethps setup in a terminal, or uninstall ETHPS."] };
  }
  const change = { uses: wanted };
  if (documents === false && profile.documents) return { ok: false, problems: ["The document reader checks links and PDFs you share; it can't be turned off."] };
  change.documents = documents === true || profile.documents !== false;
  if (change.documents && !wanted.includes("chat")) delete change.documents;
  const next = normalizeProfile({ ...profile, ...change });
  if (!next.ok) return next;
  const added = next.profile.uses.filter((u) => !profile.uses.includes(u));
  const removed = profile.uses.filter((u) => !next.profile.uses.includes(u));
  return { ok: true, profile: next.profile, added, removed };
}

/**
 * Installs and registers what the new ways of use need, unregisters the assistants taken out, and saves
 * the profile. Nothing is saved when an install fails.
 */
export async function applyUses(profile, change, ctx) {
  const plan = planUses(profile, change, { fromPage: Boolean(ctx.page) });
  if (!plan.ok) return plan;
  const done = await apply(plan.profile, {}, { ...ctx, withMcp: true }, "the new choices");
  if (!done.ok) return done;
  const failed = [];
  for (const use of plan.removed.filter((u) => MCP_USES.includes(u))) {
    if (!(await COMPONENTS[`mcp-${use}`].unregister())) failed.push(USE_LABELS[use]);
  }
  if (failed.length) return { ok: false, problems: [`Saved, but ETHPS could not be removed from ${failed.join(" and ")}. Remove the "ethps" server there by hand.`] };
  return { ok: true, profile: plan.profile, added: plan.added, removed: plan.removed };
}

export { NETWORKS };
