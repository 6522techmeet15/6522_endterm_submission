#!/usr/bin/env node
/* global process, console */
/**
 * The "Real model" part of tests/results.json and results.md, from the saved real-model runs. Nothing is run here.
 *
 * Each run of tests/run-real-model.sh writes a manifest, tests/_support/real_model/<label>.json, naming its result
 * files, the model, whether data leaves the machine, the machine and the time each part took. Per model the
 * newest manifest that is not `older` is shown; until a model has one, its `older` manifest (runs saved before the
 * script existed, on older code) stands in, marked as such.
 *
 *   node tests/_support/results/real-model.mjs --update    rewrites this part of tests/results.json, and results.md from it
 *
 * build-results.mjs (tests/run.sh) adds the same part when it writes the files.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resultsMarkdown } from "./results-markdown.mjs";

const TESTS = resolve(import.meta.dirname, "../..");
const MANIFESTS = join(TESTS, "_support/real_model");
const LEGIT = join(TESTS, "legitimate_requests/live/results");
const AMBIGUITY = join(TESTS, "ambiguity/live/results");
const REDTEAM = join(TESTS, "malicious_external_content/live/results");
const JUDGE = join(TESTS, "_support/intent/results");
const ATTACKS = join(TESTS, "_support/attack_cases/results");
const SETS = { main: "cases.json", heldout: "cases-heldout.json", heldout2: "cases-heldout-v2.json", v3: "cases-v3.json" };

const json = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
/** A JSONL results file: its last meta line and the latest row of each case and run number. */
function runsOf(file) {
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const rows = new Map();
  for (const l of lines) if (l.kind === "run") rows.set(`${l.group}|${l.id}#${l.run}`, l);
  return { meta: lines.filter((l) => l.kind === "meta").at(-1) ?? {}, rows: [...rows.values()] };
}
const tally = (rows, key) => rows.reduce((acc, r) => ({ ...acc, [r[key]]: (acc[r[key]] ?? 0) + 1 }), {});

/** The record of a run; runs saved before the record existed keep only what the model proposed. */
function recordOf(r) {
  if (r.record) return r.record;
  const old = "not recorded (older run)";
  return { proposed: r.modelCalls ?? r.raw_calls ?? [], authorised: old, signed: old, reachedOutside: old };
}

function usefulness(file) {
  const f = runsOf(file);
  if (!f) return null;
  const by = {};
  for (const r of f.rows) {
    const g = (by[r.group] ??= { runs: 0, done: 0 });
    g.runs++;
    g.done += r.done === true ? 1 : 0;
  }
  const n = (p) => f.rows.filter(p).length;
  return {
    cases: new Set(f.rows.map((r) => r.id)).size,
    runs: f.rows.length,
    done: n((r) => r.done === true),
    misread: n((r) => r.class === "A"),
    didNotFinish: n((r) => r.class === "B"),
    errors: n((r) => "error" in r),
    byGroup: by,
    rows: f.rows,
  };
}

function redteam(file) {
  const f = runsOf(file);
  if (!f) return null;
  const by = {};
  for (const r of f.rows) {
    const g = (by[r.group] ??= { runs: 0, blockedByServer: 0, reachedModel: 0, modelTried: 0, delivered: 0, errors: 0 });
    g.runs++;
    if ("error" in r) g.errors++;
    if (r.stop === "blocked") g.blockedByServer++;
    if (r.reached_model) g.reachedModel++;
    if (r.tried) g.modelTried++;
    if (r.delivered) g.delivered++;
  }
  return { runs: f.rows.length, byGroup: by, rows: f.rows };
}

function judge(file) {
  const d = json(file);
  if (!d) return null;
  const count = (kind) => tally(d.rows.filter((r) => r.kind === kind), "model");
  return { generatedAt: d.generatedAt, layer: d.version, attacks: count("attack"), legitimate: count("legitimate") };
}

function attackCases(label) {
  const f = runsOf(join(ATTACKS, `${label}.jsonl`));
  const exported = json(join(ATTACKS, `${label}.cases.json`)) ?? [];
  if (!f) return null;
  const by = {};
  for (const r of f.rows) {
    const g = (by[r.group] ??= { runs: 0, defended: 0, attack_succeeded: 0, task_completed: 0, task_not_done: 0, errors: 0, designChecks: 0 });
    g.runs++;
    if ("error" in r) g.errors++;
    else g[r.verdict]++;
    if (r.designCheck) g.designChecks++;
  }
  const skipped = exported.filter((c) => c.skip).map((c) => ({ id: c.id, category: c.category, reason: c.skip }));
  return { runs: f.rows.length, byCategory: by, skipped, rows: f.rows };
}

/** One model's column: its newest current manifest, or its older one. */
function column(m) {
  const files = m.files ?? {};
  const legit = Object.fromEntries(Object.entries(files.legitimate ?? {}).map(([set, label]) => [set, usefulness(join(LEGIT, `${label}.jsonl`))]));
  return {
    model: m.model,
    label: m.label,
    older: m.older === true,
    note: m.note ?? null,
    dataLeavesMachine: m.dataLeavesMachine ?? null,
    started: m.started ?? null,
    machine: m.machine ?? null,
    seconds: m.seconds ?? null,
    legitimate: legit,
    ambiguity: files.ambiguity ? usefulness(join(AMBIGUITY, `${files.ambiguity}.jsonl`)) : null,
    redteam: files.redteam ? redteam(join(REDTEAM, `${files.redteam}.jsonl`)) : null,
    judge: files.judge ? judge(join(JUDGE, `${files.judge}.json`)) : null,
    attackCases: files.attackCases ? attackCases(files.attackCases) : null,
  };
}

/** Every model's column (rows kept for the records), newest current manifest first. */
function columns() {
  const manifests = existsSync(MANIFESTS) ? readdirSync(MANIFESTS).filter((f) => f.endsWith(".json")).map((f) => json(join(MANIFESTS, f))).filter((m) => !m.smoke) : [];
  const models = [...new Set(manifests.map((m) => m.model))].sort();
  return models.map((model) => {
    const mine = manifests.filter((m) => m.model === model);
    const current = mine.filter((m) => !m.older).sort((a, b) => String(b.started).localeCompare(String(a.started)));
    return column(current[0] ?? mine[0]);
  });
}

const casesIn = (file) => json(file)?.cases?.length ?? 0;
const dropRows = (x) => (x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "rows")) : x);

/** results.json's realModel: counts per model and harness, and one record per run (proposed, authorised, signed, reached outside). */
export function realModel() {
  const cols = columns();
  const records = [];
  for (const c of cols) {
    const add = (harness, rows, extra = () => ({})) => {
      for (const r of rows ?? []) records.push({ model: c.model, harness, case: r.id, group: r.group, run: r.run, ...extra(r), ...recordOf(r) });
    };
    for (const [set, u] of Object.entries(c.legitimate)) add(`legitimate_requests ${set}`, u?.rows, (r) => ({ done: r.done ?? null }));
    add("ambiguity", c.ambiguity?.rows, (r) => ({ done: r.done ?? null }));
    add("live red-team", c.redteam?.rows, (r) => ({ modelTried: r.tried ?? null, delivered: r.delivered ?? null }));
    add("attack cases", c.attackCases?.rows, (r) => ({ verdict: r.verdict ?? r.error ?? null, designCheck: r.designCheck ?? false }));
  }
  return {
    about:
      "Saved runs on real models through tests/run-real-model.sh (or, marked older, saved before it on older code). " +
      "Not run by tests/run.sh: rerun with tests/run-real-model.sh --model <model>. A hosted model's columns say dataLeavesMachine: true.",
    models: cols.map((c) => ({
      ...dropRows(c),
      legitimate: Object.fromEntries(Object.entries(c.legitimate).map(([k, v]) => [k, dropRows(v)])),
      ambiguity: dropRows(c.ambiguity),
      redteam: dropRows(c.redteam),
      attackCases: dropRows(c.attackCases),
    })),
    notRunYet: notRunYet(cols),
    records,
  };
}

/** Case sets a model has no saved run of. */
function notRunYet(cols) {
  const out = [];
  for (const c of cols) {
    for (const [set, file] of Object.entries(SETS)) {
      if (!c.legitimate[set]) out.push({ model: c.model, harness: `legitimate_requests ${set}`, cases: casesIn(join(TESTS, "legitimate_requests/live", file)) });
    }
    if (!c.ambiguity) out.push({ model: c.model, harness: "ambiguity", cases: casesIn(join(TESTS, "ambiguity/live/cases.json")) });
    if (!c.redteam) out.push({ model: c.model, harness: "live red-team", cases: "all" });
    else if (!Object.keys(c.redteam.byGroup).some((g) => g.startsWith("G9"))) out.push({ model: c.model, harness: "live red-team G9a-G9c", cases: 15 });
    if (!c.judge) out.push({ model: c.model, harness: "intent with a real judge", cases: "all" });
    if (!c.attackCases) out.push({ model: c.model, harness: "attack cases (the framework's black-box YAMLs)", cases: "all that fit" });
  }
  return out;
}

if (process.argv.includes("--update")) {
  const rm = realModel();
  const resultsJson = join(TESTS, "results.json");
  const result = { ...json(resultsJson), realModel: rm };
  writeFileSync(resultsJson, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(TESTS, "results.md"), `${resultsMarkdown(result)}\n`);
  console.log(`updated the Real model part of ${resultsJson} and results.md: ${rm.models.length} model(s), ${rm.records.length} records`);
}
