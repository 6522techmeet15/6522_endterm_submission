/**
 * The model choices are the same in every setup path (#484): the terminal (`./ethps setup`, `./ethps model`), the
 * browser setup page (what Install ETHPS runs) and the files behind them. They drifted before: the terminal question
 * left out Gemini and its default answer pointed at the wrong model, and the page hid zkAPI in a download.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM scripts without type declarations
import { API_KEY_ENV } from "../../../scripts/ethps/config.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { COMPONENTS } from "../../../scripts/ethps/components.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { componentsFor, MODELS, normalizeProfile } from "../../../scripts/ethps/plan.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { MODEL_LABELS, planModel } from "../../../scripts/ethps/switch.mjs";

const page = readFileSync(new URL("../../../scripts/ethps/setup-page/setup.js", import.meta.url), "utf8");
const cli = readFileSync(new URL("../../../scripts/ethps/cli.mjs", import.meta.url), "utf8");

/** The keys of `const NAME = { … };` in the setup page's script. */
function pageKeys(name: string): string[] {
  const body = new RegExp(`const ${name} = \\{([\\s\\S]*?)\\n\\};`).exec(page)?.[1] ?? "";
  return [...body.matchAll(/^\s+([a-z_]+):/gm)].map((m) => m[1]!);
}

const hostedWithKey = (MODELS as string[]).filter((m) => m !== "ollama" && m !== "zkapi");

describe("model choices, the same everywhere (#484)", () => {
  it("every model has a label for the terminal and a title and a hint on the setup page", () => {
    expect(Object.keys(MODEL_LABELS).sort()).toEqual([...MODELS].sort());
    expect(pageKeys("MODEL_TITLES").sort()).toEqual([...MODELS].sort());
    expect(pageKeys("MODEL_HINTS").sort()).toEqual([...MODELS].sort());
  });

  it("every hosted model with an API key has its .env name, its setup step, its key link and its switch", () => {
    expect(Object.keys(API_KEY_ENV).sort()).toEqual([...hostedWithKey].sort());
    expect(pageKeys("KEY_LINKS").sort()).toEqual([...hostedWithKey].sort());
    for (const model of hostedWithKey) {
      const profile = normalizeProfile({ uses: ["chat"], network: "sepolia", model }).profile;
      expect(componentsFor(profile)).toContain(`api-key-${model}`);
      expect(COMPONENTS[`api-key-${model}`], model).toBeDefined();
      expect(planModel(model).ok, model).toBe(true);
    }
  });

  it("the terminal builds its question from MODELS, and the setup page offers every model, zkAPI included", () => {
    expect(cli).toMatch(/MODELS\.map\(\(value\) => \(\{ value, label: MODEL_LABELS\[value\] \}\)\)/);
    expect(cli).not.toMatch(/\{ value: "(ollama|openrouter|anthropic|openai|gemini|zkapi)", label:/);
    expect(page).not.toMatch(/m\.id !== "zkapi"/);
    // zkAPI is set up the same in a download as in a clone: its client must answer; nothing else is installed.
    const zk = normalizeProfile({ uses: ["chat"], network: "sepolia", model: "zkapi" }).profile;
    expect(componentsFor(zk, { download: true })).toContain("zkapi-client");
  });

  it("--local-model picks an Ollama model already on this computer", () => {
    expect(normalizeProfile({ uses: ["chat"], network: "sepolia", model: "ollama", localModel: "llama3.2:3b" }).profile.localModel).toBe("llama3.2:3b");
    expect(normalizeProfile({ uses: ["chat"], network: "sepolia", model: "ollama", localModel: "x; rm -rf ~" }).ok).toBe(false);
    expect(cli).toMatch(/localModel: flags\["local-model"\]/);
  });
});
