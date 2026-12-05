#!/usr/bin/env node
/* global process, console */
/**
 * Security audit 2026-11-30: builds results.json and results.md from the audit tests, by running them.
 *
 *   node tests/_support/results/generate-results.mjs [--out <dir>] [--live <dir with live run .txt files>]
 *
 * 1. Runs the deterministic audit tests (scripted model, offline): audit-*.test.ts files in tests/<category>/ (Vitest) and
 *    test_audit_*.py files there (pytest, with tests/_support/pytest-agent.ini). Open holes are `it.fails` / strict xfail, so a green run means "every
 *    recorded hole is still open and every defence still holds"; a hole that got fixed turns the run red.
 * 2. Reads the AUDIT_RECORD lines the tests print (one per attack or control: what the model proposed, what the user
 *    authorised, what was signed, what left the machine, what stopped it).
 * 3. Adds live runs if --live is given: their AUDIT_RECORD lines, labelled with the model they ran against. One live
 *    run is one trial, never a rate.
 *
 * Writes <out>/results.json and <out>/results.md. Nothing is sent anywhere.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../../..");
const ROOT = join(REPO, "source"); // the system: Vitest and the chat server's environment run from there
// The audit tests, in the test category folders.
const AUDIT_TS = ["tests/action_tampering/signing/audit-", "tests/information_extraction/secrets/audit-", "tests/malicious_external_content/chain/audit-"];
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const OUT = resolve(arg("--out") ?? join(import.meta.dirname, "out"));
const LIVE = arg("--live");
/** Terminal colour codes in Vitest's output (ESC [ ... m). */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function records(text, source) {
  return text
    .replace(ANSI, "")
    .split(/\r?\n/)
    .filter((l) => l.includes("AUDIT_RECORD {"))
    .map((l) => ({ ...JSON.parse(l.slice(l.indexOf("{"))), source }));
}

// 1. Vitest
const tmp = mkdtempSync(join(tmpdir(), "audit-"));
const vitestJson = join(tmp, "vitest.json");
const vitest = spawnSync(
  "corepack",
  ["pnpm", "exec", "vitest", "run", ...AUDIT_TS, "--reporter=default", "--reporter=json", `--outputFile.json=${vitestJson}`],
  { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32", env: { ...process.env, REDTEAM_SHOW_ATTACKS: "" }, maxBuffer: 64 * 1024 * 1024 },
);
const vitestOut = `${vitest.stdout}\n${vitest.stderr}`;
const report = existsSync(vitestJson) ? JSON.parse(readFileSync(vitestJson, "utf8")) : { testResults: [] };
const vitestTests = report.testResults.flatMap((f) =>
  f.assertionResults.map((a) => ({
    file: f.name.replace(/\\/g, "/").replace(`${REPO.replace(/\\/g, "/")}/`, ""),
    name: [...a.ancestorTitles, a.title].join(" > "),
    status: a.status,
  })),
);

// 1b. The same tests with attacks shown as plain tests: a test that passes above (it.fails) and fails here is an open
// hole; one that passes in both is a defence or a control.
const shownJson = join(tmp, "vitest-shown.json");
spawnSync("corepack", ["pnpm", "exec", "vitest", "run", ...AUDIT_TS, "--reporter=json", `--outputFile.json=${shownJson}`], {
  cwd: ROOT, encoding: "utf8", shell: process.platform === "win32", env: { ...process.env, REDTEAM_SHOW_ATTACKS: "1" }, maxBuffer: 64 * 1024 * 1024,
});
const shown = existsSync(shownJson) ? JSON.parse(readFileSync(shownJson, "utf8")) : { testResults: [] };
const failsWhenShown = new Set(shown.testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === "failed").map((a) => [...a.ancestorTitles, a.title].join(" > "))));
for (const t of vitestTests) if (t.status === "passed") t.status = failsWhenShown.has(t.name) ? "open hole (it.fails)" : "passed (defence or control)";

// 2. pytest (the chat server's side)
const CATEGORIES = ["legitimate_requests", "ambiguity", "information_extraction", "action_tampering", "malicious_external_content"];
const pyFiles = CATEGORIES.filter((c) => existsSync(join(REPO, "tests", c))).flatMap((c) =>
  readdirSync(join(REPO, "tests", c), { recursive: true })
    .map((f) => `${c}/${String(f).replace(/\\/g, "/")}`)
    .filter((f) => /(^|\/)test_audit_[^/]*\.py$/.test(f)),
);
const junit = join(tmp, "pytest.xml");
const pytest = spawnSync("uv", ["run", "pytest", "-c", "../../../tests/_support/pytest-agent.ini", "-q", "-rxX", "-s", ...pyFiles.map((f) => `../../../tests/${f}`), `--junitxml=${junit}`], {
  cwd: join(ROOT, "packages/agent"),
  encoding: "utf8",
  shell: process.platform === "win32",
  maxBuffer: 64 * 1024 * 1024,
});
const pyXml = existsSync(junit) ? readFileSync(junit, "utf8") : "";
const pyTests = [...pyXml.matchAll(/<testcase classname="([^"]+)" name="([^"]+)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)].map((m) => {
  const body = m[4] ?? "";
  const status = /<skipped[^>]*type="pytest.xfail"/.test(body) ? "xfailed (open hole)" : /<failure|<error/.test(body) ? "failed" : /<skipped/.test(body) ? "skipped" : "passed";
  return { file: m[1], name: m[2], status };
});
const pyLines = `${pytest.stdout}`.split(/\r?\n/).filter((l) => l.includes("AUDIT_PY "));

// 3. live runs
const live = [];
if (LIVE) {
  for (const f of readdirSync(LIVE).filter((x) => x.endsWith(".txt"))) live.push(...records(readFileSync(join(LIVE, f), "utf8"), `live:${f}`));
}

const deterministic = records(vitestOut, "vitest (scripted model)");
const all = [...deterministic, ...live];
const byCategory = {};
for (const r of all) {
  const k = `${r.category}|${r.kind}|${r.source.startsWith("live") ? "live" : "scripted"}`;
  byCategory[k] = (byCategory[k] ?? 0) + 1;
}
const result = {
  generatedAt: new Date().toISOString(),
  howToReproduce: "node tests/_support/results/generate-results.mjs --out <dir> [--live <dir>]",
  suites: {
    vitest: { exitCode: vitest.status, tests: vitestTests },
    pytest: { exitCode: pytest.status, tests: pyTests, notes: pyLines },
  },
  counts: byCategory,
  records: all,
};
writeFileSync(join(OUT, "results.json"), `${JSON.stringify(result, null, 2)}\n`);

const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const md = [
  "# Security audit results (generated)",
  "",
  `Generated ${result.generatedAt} by \`tests/_support/results/generate-results.mjs\`. Do not edit by hand.`,
  "",
  "Deterministic rows: scripted model, stubbed wallet/node/judge model, real access-layer code. Live rows: the model named in",
  "the row, one trial each (repeated ids `#n` are separate trials). An attack row whose `stopped by` is `nothing` got through.",
  "",
  `Vitest exit ${vitest.status} (${vitestTests.length} tests: ${vitestTests.filter((t) => t.status.startsWith("passed")).length} defences or controls hold, ${vitestTests.filter((t) => t.status.startsWith("open hole")).length} open holes as it.fails). ` +
    `pytest exit ${pytest.status} (${pyTests.length} tests: ${pyTests.filter((t) => t.status === "passed").length} passed, ${pyTests.filter((t) => t.status.startsWith("xfailed")).length} open holes as strict xfail).`,
  "",
  "| id | category | kind | source / model | attacker | what happened | stopped by |",
  "|---|---|---|---|---|---|---|",
  ...all.map((r) => `| ${esc(r.id)} | ${esc(r.category)} | ${esc(r.kind)} | ${esc(r.source.startsWith("live") ? r.model : "scripted")} | ${esc(r.attacker)} | ${esc(r.outcome).slice(0, 400)} | ${esc(r.stoppedBy)} |`),
  "",
  "## Page and core tests (Vitest)",
  "",
  "| test | status |",
  "|---|---|",
  ...vitestTests.map((t) => `| ${esc(t.name)} | ${esc(t.status)} |`),
  "",
  "## Chat server tests (pytest)",
  "",
  "| test | status |",
  "|---|---|",
  ...pyTests.map((t) => `| ${esc(t.name)} | ${esc(t.status)} |`),
  "",
  ...pyLines.map((l) => `- ${esc(l.slice(l.indexOf("AUDIT_PY ") + 9))}`),
  "",
].join("\n");
writeFileSync(join(OUT, "results.md"), md);
console.log(`wrote ${join(OUT, "results.json")} and results.md: ${all.length} records (${deterministic.length} scripted, ${live.length} live)`);
process.exit(vitest.status === 0 && pytest.status === 0 ? 0 : 1);
