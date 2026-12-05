/* global process */
/**
 * The chat server's models (the scope guard and the span reader's tagger, about 50 MB) for the installers.
 *
 * A clone and the release zips carry them in their code folders. The installers (ETHPS-Setup.exe, .dmg,
 * .AppImage) leave them out to stay small: their release folder's marker lists the model files' hashes
 * under `models`, and setup downloads ETHPS-models.tar.gz of the same release with gh into
 * <ETHPS home>/models/<version>/ (only when the chat page is chosen). That folder is writable, so every
 * start checks it again against the hashes in the installed copy's read-only marker before the chat
 * server may use it: a changed guardrail model never runs.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ethpsHome, LAYOUT, readMarker, sha256File } from "../../packages/shared/config/install.mjs";
import { ghCli, unpack } from "./release.mjs";
import { ROOT } from "./system.mjs";

/** The env variables (read by the Python code) that point it at each model folder or file. */
const MODEL_ENV = {
  "packages/agent/llm_guardrails/scope_model/": (dir) => ({ SCOPE_GUARD_MODEL_DIR: dir }),
  "packages/agent/span_reader/tagger/": (dir) => ({ SPAN_READER_MODEL: join(dir, "model_q8.onnx") }),
};

/** The model files this code's marker says live outside it ({ file: sha256 }), or null when they are inside. */
export function externalModels(root = ROOT) {
  const models = readMarker(root)?.models;
  return models && typeof models === "object" && Object.keys(models).length ? models : null;
}

export const modelsDir = (version, env = process.env) => join(ethpsHome(env), LAYOUT.release.modelsFolder, version);

/** Files of `models` that are missing or changed under `dir`: [{ file, problem }]. */
export function modelProblems(models, dir) {
  const problems = [];
  for (const [file, expected] of Object.entries(models)) {
    const path = join(dir, ...file.split("/"));
    if (!existsSync(path)) problems.push({ file, problem: "missing" });
    else if (sha256File(path) !== expected) problems.push({ file, problem: "changed" });
  }
  return problems;
}

/**
 * What the chat server needs to find the models: { ok: true, env } (env is empty when they are in the
 * code folder), or { ok: false, message } when they are not downloaded or were changed.
 */
export function modelEnv(root = ROOT, env = process.env) {
  const models = externalModels(root);
  if (!models) return { ok: true, env: {} };
  const marker = readMarker(root);
  const dir = modelsDir(marker.version, env);
  const problems = modelProblems(models, dir);
  if (problems.length) {
    const shown = problems.slice(0, 3).map((p) => `${p.file} (${p.problem})`).join(", ");
    return {
      ok: false,
      message: `The chat page's models in ${dir} are not complete or were changed (${shown}), so the chat server was not started. Run ./ethps start again: it downloads them again (it needs gh, logged in).`,
    };
  }
  const out = {};
  for (const [prefix, toEnv] of Object.entries(MODEL_ENV)) {
    if (Object.keys(models).some((f) => f.startsWith(prefix))) Object.assign(out, toEnv(join(dir, ...prefix.split("/").filter(Boolean))));
  }
  return { ok: true, env: out };
}

/**
 * Downloads ETHPS-models.tar.gz of this code's release with gh, checks every file and puts it in place.
 * Returns { ok, text }.
 */
export async function downloadModels(root = ROOT, { gh = ghCli, extract = unpack, env = process.env } = {}) {
  const models = externalModels(root);
  if (!models) return { ok: true, text: "The models are part of this folder." };
  const marker = readMarker(root);
  const repository = marker.repository ?? "";
  const tag = `v${marker.version}`;
  const page = `https://github.com/${repository}/releases/tag/${tag}`;
  const auth = await gh(["auth", "status"]);
  if (!auth?.ok) {
    const why = auth === null ? "gh (GitHub's command-line tool) is not installed" : "gh is not logged in";
    return {
      ok: false,
      text: `The chat page's models (about 50 MB) come from the repository's release, and ${why}. Install gh from https://cli.github.com and run gh auth login, then retry. Or install from the ETHPS zip on ${page}, which includes them.`,
    };
  }
  const final = modelsDir(marker.version, env);
  const tmp = mkdtempSync(join(tmpdir(), "ethps-models-"));
  const partial = `${final}.partial-${process.pid}`;
  try {
    const asset = LAYOUT.release.modelsAsset;
    const got = await gh(["release", "download", tag, "--repo", repository, "--pattern", asset, "--dir", tmp]);
    if (!got?.ok) return { ok: false, text: `The models could not be downloaded from ${page} (no network, or no access to the repository). Retry, or install from the ETHPS zip, which includes them.` };
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    if (!(await extract(join(tmp, asset), partial))) return { ok: false, text: "The models' download could not be unpacked. Retry." };
    const problems = modelProblems(models, partial);
    if (problems.length) return { ok: false, text: `The downloaded models do not match this version's hashes (${problems[0].file}), so they were not used. Retry, or install from the ETHPS zip.` };
    rmSync(final, { recursive: true, force: true });
    renameSync(partial, final);
    return { ok: true, text: `Downloaded to ${final}.` };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(partial, { recursive: true, force: true });
  }
}
