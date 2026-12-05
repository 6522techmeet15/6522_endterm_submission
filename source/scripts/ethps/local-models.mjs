/* global process */
/**
 * The Ollama models already on this computer (#464), read from Ollama's manifest files so it works while
 * Ollama is stopped. Read-only: never writes to Ollama's folders. The chat server finds them the same way
 * (packages/agent/agent_core/providers/local_models/discovery.py).
 */
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";

/** Ollama's Linux install script runs it as a service under its own user, with its models here. */
export const LINUX_SERVICE_DIR = "/usr/share/ollama/.ollama/models";

/** The user's own models folder: OLLAMA_MODELS when set, else ~/.ollama/models (where `ollama serve` looks). */
export const userModelsDir = (env = process.env) => env.OLLAMA_MODELS || join(homedir(), ".ollama", "models");

/** Where Ollama keeps models on this computer: the user's folder, then (Linux, OLLAMA_MODELS unset) the service's. */
export function ollamaModelDirs(env = process.env, platform = process.platform) {
  if (env.OLLAMA_MODELS) return [env.OLLAMA_MODELS];
  return platform === "linux" ? [userModelsDir(env), LINUX_SERVICE_DIR] : [userModelsDir(env)];
}

/** "qwen3" -> "qwen3:latest"; names compare in this form. */
export const fullName = (name) => (name.includes(":") ? name : `${name}:latest`);

/** manifests/<registry>/<namespace>/<model>/<tag> -> the name `ollama run` accepts. */
function nameOf(parts) {
  let prefix = parts.slice(0, -2);
  const [model, tag] = parts.slice(-2);
  if (prefix[0] === "registry.ollama.ai" && prefix[1] === "library") prefix = [];
  else if (prefix[0] === "registry.ollama.ai") prefix = prefix.slice(1);
  return [...prefix, model].join("/") + ":" + tag;
}

function files(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));
  } catch {
    return [];
  }
}

/**
 * The chat models in each folder: { name, sizeBytes, dir }, the first folder winning for a name. Embedding-only
 * or unreadable manifests are left out. Whether the model's blobs are all there is left to Ollama.
 */
export function installedOllamaModels(dirs = ollamaModelDirs()) {
  const found = new Map();
  for (const dir of dirs) {
    const manifests = join(dir, "manifests");
    for (const file of files(manifests)) {
      let layers;
      try {
        layers = JSON.parse(readFileSync(file, "utf8")).layers;
      } catch {
        continue;
      }
      if (!Array.isArray(layers) || !layers.some((l) => l?.mediaType === "application/vnd.ollama.image.model")) continue;
      const parts = relative(manifests, file).split(sep);
      if (parts.length < 3) continue;
      const name = nameOf(parts);
      if (/embed/i.test(name) || found.has(name)) continue;
      found.set(name, { name, sizeBytes: layers.reduce((sum, l) => sum + (Number(l?.size) || 0), 0), dir });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The folder holding `name`'s manifest (only that it exists), or null. */
export function modelDirOf(name, dirs = ollamaModelDirs()) {
  const [model, tag = "latest"] = name.split(":");
  const path = model.includes("/") ? model.split("/") : ["library", model];
  return dirs.find((dir) => existsSync(join(dir, "manifests", "registry.ollama.ai", ...path, tag))) ?? null;
}

const readable = (dir) => {
  try {
    accessSync(join(dir, "blobs"), constants.R_OK | constants.X_OK);
    return statSync(join(dir, "manifests")).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Extra environment for ETHPS's own `ollama serve`, so it uses a copy of `name` that only the Linux service has,
 * instead of downloading it again. Empty when the user's folder has it, OLLAMA_MODELS is set, or the folder
 * can't be read. OLLAMA_NOPRUNE: that folder is the service's, so this Ollama must not clean it up.
 */
export function serveEnvFor(name, env = process.env, dirs = ollamaModelDirs(env)) {
  if (env.OLLAMA_MODELS || !name) return {};
  const dir = modelDirOf(name, dirs);
  if (!dir || dir === userModelsDir(env) || !readable(dir)) return {};
  return { OLLAMA_MODELS: dir, OLLAMA_NOPRUNE: "1" };
}
