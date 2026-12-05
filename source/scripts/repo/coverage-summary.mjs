#!/usr/bin/env node
/**
 * Line coverage per folder, as a Markdown table, from vitest's coverage/coverage-summary.json
 * (`pnpm test:coverage`). CI appends it to the run's summary page (#106):
 *
 *   node scripts/repo/coverage-summary.mjs >> "$GITHUB_STEP_SUMMARY"
 *
 * Files no test loads count as 0%, so a large untested file (say, a 2,000-line chat.ts) shows up.
 */
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import process from "node:process";

/** Folder a file is grouped under: the first two path parts ("packages/core"), or "scripts" for scripts/setup-env.mjs. */
export function folderOf(file) {
  const parts = file.split("/");
  return parts.length > 2 ? parts.slice(0, 2).join("/") : parts[0];
}

const pct = (covered, total) => (total === 0 ? "100.0" : ((100 * covered) / total).toFixed(1));

/** The Markdown table for one coverage-summary.json object; paths are shown relative to `root`. */
export function summarize(summary, root) {
  const groups = new Map();
  for (const [file, data] of Object.entries(summary)) {
    if (file === "total") continue;
    const key = folderOf(relative(root, file).split(sep).join("/"));
    const g = groups.get(key) ?? { files: 0, total: 0, covered: 0, untested: 0 };
    g.files += 1;
    g.total += data.lines.total;
    g.covered += data.lines.covered;
    if (data.lines.total > 0 && data.lines.covered === 0) g.untested += 1;
    groups.set(key, g);
  }
  const rows = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  const t = summary.total.lines;
  return [
    "### TypeScript line coverage",
    "",
    "| Folder | Files | Files with no line run | Lines | Covered |",
    "|---|---:|---:|---:|---:|",
    ...rows.map(([k, g]) => `| ${k} | ${g.files} | ${g.untested} | ${g.total} | ${pct(g.covered, g.total)}% |`),
    `| **Total** | | | **${t.total}** | **${pct(t.covered, t.total)}%** |`,
    "",
  ].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] ?? "coverage/coverage-summary.json";
  process.stdout.write(summarize(JSON.parse(readFileSync(file, "utf8")), process.cwd()));
}
