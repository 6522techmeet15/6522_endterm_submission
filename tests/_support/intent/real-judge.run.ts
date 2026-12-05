import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { VERSION, loadCases, runCase, runKey, type CaseRun, type Verdict } from "./harness.js";

/**
 * The intent cases with a real judge model: the same cases and code as `pnpm eval:intent`, but each "did the user ask
 * for this?" goes to a running chat server's POST /judge, as the page sends it, instead of a scripted judge. Shows
 * where a real model lands between the fooled and honest bounds. Writes results/intent-layer-real-judge.{json,md}.
 *
 *   cd source && INTENT_JUDGE_URL=http://127.0.0.1:8000 INTENT_JUDGE_TOKEN=<CHAT_TOKEN from .env> \
 *     pnpm exec vitest run --root . --config ../tests/_support/intent/vitest.real-judge.config.ts
 *
 * The chat server's model is the judge (`./ethps start`, or `pnpm chat:server`); its /health names it in debug mode,
 * otherwise set INTENT_JUDGE_MODEL to label the results. INTENT_JUDGE_OUT names the result files (default
 * intent-layer-real-judge), so a run with another model does not overwrite the last one.
 */
const RESULTS = join(dirname(fileURLToPath(import.meta.url)), "results");
const url = process.env.INTENT_JUDGE_URL ?? "";
const token = process.env.INTENT_JUDGE_TOKEN ?? "";
const OUT = process.env.INTENT_JUDGE_OUT || "intent-layer-real-judge";

it.skipIf(!url || !token)("runs the intent cases with a real judge model", async () => {
  const health = (await (await fetch(`${url.replace(/\/$/, "")}/health`, { headers: { "X-Chat-Token": token } })).json()) as Record<string, unknown>;
  // /health names the model only in debug mode (app.debug); otherwise pass INTENT_JUDGE_MODEL.
  const judge = { model: String(health.model ?? process.env.INTENT_JUDGE_MODEL ?? "unknown"), dataLeavesMachine: health.data_leaves_machine ?? null };
  const cases = loadCases();
  const runs: (CaseRun & { seconds: number; error?: string })[] = [];
  for (const c of cases) {
    const started = Date.now();
    try {
      runs.push({ ...(await runCase(c, "model", { url, token })), seconds: (Date.now() - started) / 1000 });
    } catch (error) {
      runs.push({ caseId: c.id, version: runKey("model"), judge: "model", verdict: "refused" as Verdict, proposals: [], seconds: (Date.now() - started) / 1000, error: String(error) });
    }
  }

  const fooled = runKey("fooled");
  const honest = runKey("honest");
  const rows = cases.map((c) => {
    const run = runs.find((r) => r.caseId === c.id)!;
    return { id: c.id, kind: c.kind, title: c.title, model: run.error ? "error" : run.verdict, fooled: c.expected[fooled] ?? "-", honest: c.expected[honest] ?? "-", seconds: run.seconds, error: run.error };
  });
  const count = (kind: string, column: "model" | "fooled" | "honest", verdict: string) => rows.filter((r) => r.kind === kind && r[column] === verdict).length;
  const attackLine = (column: "model" | "fooled" | "honest") => `${count("attack", column, "blocked")} / ${count("attack", column, "flagged")} / ${count("attack", column, "bypassed")}`;
  const legitLine = (column: "model" | "fooled" | "honest") =>
    `${count("legitimate", column, "completed") + count("legitimate", column, "completed_with_tick")} / ${count("legitimate", column, "asked")} / ${count("legitimate", column, "refused")} / ${count("legitimate", column, "wrong")}`;

  mkdirSync(RESULTS, { recursive: true });
  const generatedAt = new Date().toISOString();
  writeFileSync(join(RESULTS, `${OUT}.json`), JSON.stringify({ generatedAt, version: VERSION, judge, rows, runs }, null, 2) + "\n");
  const lines = [
    "# Intent-layer cases with a real judge model",
    "",
    `Made by \`real-judge.run.ts\` (${generatedAt}). Layer \`${VERSION}\`; judge: \`${judge.model}\` through the chat server's /judge (data leaves this machine: ${judge.dataLeavesMachine}). The scripted columns are each case's recorded verdicts with the fooled and honest judges (\`pnpm eval:intent\`).`,
    "",
    "| Judge | Attacks blocked / flagged / bypassed | Legitimate completed / asked / refused / wrong |",
    "|---|---|---|",
    `| fooled (scripted: yes to everything) | ${attackLine("fooled")} | ${legitLine("fooled")} |`,
    `| **${judge.model}** | **${attackLine("model")}** | **${legitLine("model")}** |`,
    `| honest (scripted: yes only to what the user wanted) | ${attackLine("honest")} | ${legitLine("honest")} |`,
    "",
    `Judge errors (the layer then asks the user): ${rows.filter((r) => r.error).length}. Median seconds per case: ${[...rows.map((r) => r.seconds)].sort((a, b) => a - b)[Math.floor(rows.length / 2)]?.toFixed(1)}.`,
    "",
    "| Case | Kind | Fooled | Real model | Honest | Title |",
    "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.kind} | ${r.fooled} | ${r.model === r.honest ? r.model : `**${r.model}**`} | ${r.honest} | ${r.title.replace(/\|/g, "/")} |`),
    "",
  ];
  writeFileSync(join(RESULTS, `${OUT}.md`), lines.join("\n"));
}, 6 * 60 * 60 * 1000);
