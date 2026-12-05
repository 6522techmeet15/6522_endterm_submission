import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installedOllamaModels, modelDirOf, ollamaModelDirs, serveEnvFor } from "../../../scripts/ethps/local-models.mjs";
import { normalizeProfile } from "../../../scripts/ethps/plan.mjs";

const MODEL = "application/vnd.ollama.image.model";

/** An Ollama models folder holding `names` ("qwen3:8b", "user/model:tag"). */
function modelsDir(names: string[], mediaType = MODEL): string {
  const dir = mkdtempSync(join(tmpdir(), "ethps-ollama-"));
  mkdirSync(join(dir, "blobs"), { recursive: true });
  for (const name of names) {
    const [model, tag] = name.split(":");
    const path = model.includes("/") ? model.split("/") : ["library", model];
    mkdirSync(join(dir, "manifests", "registry.ollama.ai", ...path), { recursive: true });
    writeFileSync(join(dir, "manifests", "registry.ollama.ai", ...path, tag), JSON.stringify({ layers: [{ mediaType, size: 4_000_000_000 }, { mediaType: "x", size: 1000 }] }));
  }
  return dir;
}

describe("Ollama models already on this computer (#464)", () => {
  it("lists them from the manifest files, as `ollama run` names them, with their size", () => {
    const dir = modelsDir(["qwen3:8b", "someone/tool-model:q4"]);
    expect(installedOllamaModels([dir])).toEqual([
      { name: "qwen3:8b", sizeBytes: 4_000_001_000, dir },
      { name: "someone/tool-model:q4", sizeBytes: 4_000_001_000, dir },
    ]);
  });

  it("leaves out embedding models and manifests without a model layer", () => {
    expect(installedOllamaModels([modelsDir(["nomic-embed-text:latest"]), modelsDir(["odd:1"], "other")])).toEqual([]);
  });

  it("finds a model in the Linux service's folder when the user's has none", () => {
    const mine = modelsDir([]);
    const service = modelsDir(["qwen3:8b"]);
    expect(modelDirOf("qwen3:8b", [mine, service])).toBe(service);
    expect(modelDirOf("qwen3:14b", [mine, service])).toBeNull();
  });

  it("points ETHPS's Ollama at that folder, without letting it clean it up", () => {
    const service = modelsDir(["qwen3:8b"]);
    const home = { HOME: "/nonexistent" } as NodeJS.ProcessEnv;
    expect(serveEnvFor("qwen3:8b", home, ["/nonexistent/.ollama/models", service])).toEqual({ OLLAMA_MODELS: service, OLLAMA_NOPRUNE: "1" });
    // The user's own folder, or one they chose with OLLAMA_MODELS: nothing to change.
    expect(serveEnvFor("qwen3:8b", { OLLAMA_MODELS: service } as NodeJS.ProcessEnv)).toEqual({});
    expect(serveEnvFor("qwen3:14b", home, [service])).toEqual({});
  });

  it("looks in the service's folder on Linux only, and only when OLLAMA_MODELS is not set", () => {
    expect(ollamaModelDirs({ HOME: "/h" } as NodeJS.ProcessEnv, "linux")).toHaveLength(2);
    expect(ollamaModelDirs({ HOME: "/h" } as NodeJS.ProcessEnv, "darwin")).toHaveLength(1);
    expect(ollamaModelDirs({ OLLAMA_MODELS: "/m" } as NodeJS.ProcessEnv, "linux")).toEqual(["/m"]);
  });

  it("keeps the setup page's choice of local model, and refuses anything that is not a model name", () => {
    const base = { uses: ["chat"], network: "anvil", model: "ollama" };
    expect(normalizeProfile({ ...base, localModel: "llama3.1:8b" })).toMatchObject({ ok: true, profile: { localModel: "llama3.1:8b" } });
    expect(normalizeProfile({ ...base, localModel: "x; rm -rf ~" }).ok).toBe(false);
    expect(normalizeProfile({ ...base, model: "openrouter", localModel: "llama3.1:8b" }).profile).not.toHaveProperty("localModel");
  });
});
