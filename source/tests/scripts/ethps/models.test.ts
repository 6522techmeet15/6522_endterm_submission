import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs module
import { downloadModels, modelEnv, modelsDir } from "../../../scripts/ethps/models.mjs";

const SCOPE = "packages/agent/llm_guardrails/scope_model/model_q8.onnx";
const TAGGER = "packages/agent/span_reader/tagger/model_q8.onnx";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** An installer's code folder (marker with `models`) and an empty ETHPS home. */
function setup() {
  const base = mkdtempSync(join(tmpdir(), "ethps-models-"));
  const root = join(base, "code");
  mkdirSync(root, { recursive: true });
  const models = { [SCOPE]: sha("scope"), [TAGGER]: sha("tagger") };
  writeFileSync(join(root, "ethps-install.json"), JSON.stringify({ version: "1.2.0", repository: "owner/repo", files: {}, models }));
  const env = { ETHPS_HOME: join(base, "home") };
  const put = (dir: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      const path = join(dir, ...file.split("/"));
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    }
  };
  return { root, env, put };
}

describe("installer models (models.mjs)", () => {
  it("needs nothing for a folder that carries its models", () => {
    const base = mkdtempSync(join(tmpdir(), "ethps-models-"));
    writeFileSync(join(base, "ethps-install.json"), JSON.stringify({ version: "1.2.0", files: { a: "x" } }));
    expect(modelEnv(base, {})).toEqual({ ok: true, env: {} });
  });

  it("refuses missing or changed models, and points the chat server at good ones", () => {
    const { root, env, put } = setup();
    expect(modelEnv(root, env).ok).toBe(false);
    const dir = modelsDir("1.2.0", env);
    put(dir, { [SCOPE]: "scope", [TAGGER]: "changed" });
    expect(modelEnv(root, env)).toMatchObject({ ok: false });
    put(dir, { [TAGGER]: "tagger" });
    expect(modelEnv(root, env)).toEqual({
      ok: true,
      env: {
        SCOPE_GUARD_MODEL_DIR: join(dir, "packages", "agent", "llm_guardrails", "scope_model"),
        SPAN_READER_MODEL: join(dir, "packages", "agent", "span_reader", "tagger", "model_q8.onnx"),
      },
    });
  });

  it("downloads the release's models with gh and keeps them only when every hash matches", async () => {
    const { root, env, put } = setup();
    const calls: string[][] = [];
    const gh = async (args: string[]) => (calls.push(args), { ok: true, stdout: "", stderr: "" });
    const good = await downloadModels(root, { gh, env, extract: async (_: string, dir: string) => (put(dir, { [SCOPE]: "scope", [TAGGER]: "tagger" }), true) });
    expect(good.ok).toBe(true);
    expect(calls[1]).toEqual(expect.arrayContaining(["release", "download", "v1.2.0", "--repo", "owner/repo", "ETHPS-models.tar.gz"]));
    expect(readFileSync(join(modelsDir("1.2.0", env), ...SCOPE.split("/")), "utf8")).toBe("scope");

    const other = setup();
    const bad = await downloadModels(other.root, { gh, env: other.env, extract: async (_: string, dir: string) => (other.put(dir, { [SCOPE]: "tampered", [TAGGER]: "tagger" }), true) });
    expect(bad.ok).toBe(false);
    expect(modelEnv(other.root, other.env).ok).toBe(false);
  });

  it("says how to get gh when it is missing or logged out", async () => {
    const { root, env } = setup();
    expect((await downloadModels(root, { gh: async () => null, env })).text).toMatch(/gh .*not installed/);
    expect((await downloadModels(root, { gh: async () => ({ ok: false, stdout: "", stderr: "" }), env })).text).toMatch(/not logged in/);
  });
});
