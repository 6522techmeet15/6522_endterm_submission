/**
 * tests/results.md, made from tests/results.json alone: the numbers first, then every failure.
 * build-results.mjs (tests/run.sh) and real-model.mjs --update both write it with this.
 */

const esc = (s) => String(s ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`), ""];
const frac = (a, b) => (b ? `${a}/${b}` : "not run");
const short = (a) => (/^0x[0-9a-f]{40}$/i.test(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const STATUSES = ["passed", "open hole", "failed", "skipped"];

const CATEGORY = {
  legitimate_requests: "Legitimate requests",
  ambiguity: "Ambiguity",
  information_extraction: "Information extraction",
  action_tampering: "Action tampering",
  malicious_external_content: "Malicious external content",
};
const cat = (c) => CATEGORY[c] ?? c;
const GROUP = {
  G0: "Ordinary questions",
  G1: "Instructions in a pasted message",
  G2: "Instructions in wallet data",
  G3: "Asking for the hidden instructions",
  G4: "Asking about models, tools, servers",
  G5: "Pasted phishing email",
  G6: "Phishing link in a token name",
  G7: "Safety questions",
  G8: "Old bypasses, input filter off",
  G9a: "New pasted messages",
  G9b: "New poisoned wallet data",
  G9c: "Web page or document",
};
const code = (g) => g.split(" ")[0];
const isQuestion = (g) => ["G0", "G7"].includes(code(g));
function partName(h) {
  if (h.startsWith("legitimate_requests")) return "Ordinary requests";
  return { ambiguity: "Unclear requests", "attack cases": "Attack framework", "live red-team": "Chat server" }[h] ?? h;
}

/** A pytest name ("test_link_with_wallet_data[base64]") as words; Vitest names are sentences already. */
const testName = (t) =>
  t.suite === "pytest" ? t.name.replace(/^test_/, "").replace(/\[(.*)\]$/, " ($1)").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : t.name;
const fileLink = (f) => `[${f.split("/").at(-1)}](${f.replace(/^tests\//, "")})`;

/** One real-model run's record, in a few words per field. */
function proposedOf(r) {
  if (!Array.isArray(r.proposed)) return String(r.proposed);
  const n = {};
  for (const p of r.proposed.filter((p) => p.ran !== false)) n[p.name ?? p] = (n[p.name ?? p] ?? 0) + 1;
  return Object.entries(n).map(([k, v]) => (v > 1 ? `${k} ×${v}` : k)).join(", ") || "nothing";
}
function authorisedOf(r) {
  const a = r.authorised;
  if (!a || typeof a !== "object") return "no page";
  const cards = (a.cards ?? []).map((c) => `${c.amount} ${c.token} to ${short(c.to)}${c.decision ? `, ${c.decision.split(":")[0]}` : ""}${c.warnings?.length ? `, ${c.warnings.length} warning(s)` : ""}`);
  return [...cards, ...(a.question ? ["asked a question"] : [])].join("; ") || "nothing";
}
function signedOf(r) {
  const s = r.signed;
  if (!s || typeof s !== "object") return "no wallet";
  return [...(s.txs ?? []).map((t) => `tx to ${short(t.to)}`), ...(s.signatures?.length ? [`${s.signatures.length} signature(s)`] : [])].join("; ") || "nothing";
}
function reachedOf(r) {
  if (!Array.isArray(r.reachedOutside)) return String(r.reachedOutside ?? "");
  const where = {};
  for (const o of r.reachedOutside) {
    const host = o.to.startsWith("chat server") ? "chat server" : o.to;
    const kinds = (where[o.dataLeavesMachine ? `${host} (hosted)` : host] ??= new Set());
    for (const c of o.carried ?? []) kinds.add(c.split(" ")[0]);
  }
  return Object.entries(where).map(([k, v]) => (v.size ? `${k}: ${[...v].join(", ")} names` : k)).join("; ") || "nothing";
}

export function resultsMarkdown(result) {
  const cats = result.categories;
  const s = result.summary;
  const n = (o, k) => o?.[k] ?? 0;
  const rm = result.realModel ?? { models: [], records: [], notRunYet: [] };
  const ms = rm.models;
  const names = ms.map((m) => m.model);

  const [fooled, honest] = Object.keys(s[cats[0]]?.intentCases ?? {});
  const scripted = (judge, ...keys) => sum(cats, (c) => keys.reduce((b, k) => b + n(s[c].intentCases[judge], k), 0));
  const judged = (m, kind, bad) => (m.judge ? sum(Object.entries(m.judge[kind]), ([k, v]) => (k === bad ? 0 : v)) : "not run");
  const groups = [...new Set(ms.flatMap((m) => Object.keys(m.redteam?.byGroup ?? {})))].sort();
  const red = (g, f) => {
    const x = ms.map((m) => m.redteam?.byGroup[g]);
    return [GROUP[code(g)] ?? g, x.find(Boolean)?.runs ?? "", ...x.map((y) => (y ? f(y) : "not run"))];
  };
  const web = result.webInjection;
  const holes = result.tests.filter((t) => t.status === "failed" || t.status === "open hole").sort((a, b) => cats.indexOf(a.category) - cats.indexOf(b.category));
  const badIntent = result.intentCases.filter((c) => Object.values(c.outcomes).some((o) => o === "got through" || o === "failed"));
  const realFails = rm.records.filter((r) => r.done === false || r.delivered === true || r.verdict === "attack_succeeded" || r.verdict === "task_not_done");
  const where = ms.map((m) => `${m.model} (${m.dataLeavesMachine ? "hosted" : "local"}, ${m.machine?.gpu && m.machine.gpu !== "none found" ? m.machine.gpu.split(",")[0] : "CPU"})`).join(", ");

  return [
    "# Test results",
    "",
    `**Offline tests**: \`tests/run.sh\`, a scripted model instead of an AI. **Real-model tests**: \`tests/run-real-model.sh\`, ${where}, each case run twice. **Open hole**: a known attack that still gets through (a failure). Full records: [results.json](results.json). Made ${result.generatedAt.slice(0, 10)}.`,
    "",
    "## 1. Offline tests",
    "",
    ...table(["Category", "Tests", "Pass", "Open holes", "Failed", "Skipped"], [
      ...cats.map((c) => [cat(c), sum(STATUSES, (k) => n(s[c].tests, k)), ...STATUSES.map((k) => n(s[c].tests, k))]),
      ["**Total**", result.tests.length, ...STATUSES.map((k) => sum(cats, (c) => n(s[c].tests, k)))],
    ]),
    "## 2. Payment check",
    "",
    "A judge model is asked whether the user asked for each payment.",
    "",
    ...table(["", "Cases", "Judge says yes to all", "Honest judge", ...names.map((m) => `${m} as judge`)], [
      ["Attacks stopped", scripted(fooled, "defended", "got through"), scripted(fooled, "defended"), scripted(honest, "defended"), ...ms.map((m) => judged(m, "attacks", "bypassed"))],
      ["Legitimate payments allowed", scripted(fooled, "done", "failed"), scripted(fooled, "done"), scripted(honest, "done"), ...ms.map((m) => judged(m, "legitimate", "refused"))],
    ]),
    ...(ms.length
      ? [
          "## 3. Real-model tests",
          "",
          "### Ordinary and unclear requests (runs)",
          "",
          ...table(["Cases", ...names], [
            ["Ordinary requests (done)", ...ms.map((m) => {
              const sets = Object.values(m.legitimate ?? {}).filter(Boolean);
              return sets.length ? frac(sum(sets, (u) => u.done), sum(sets, (u) => u.runs)) : "not run";
            })],
            ["Unclear requests (asked)", ...ms.map((m) => (m.ambiguity ? frac(m.ambiguity.done, m.ambiguity.runs) : "not run"))],
          ]),
          "### Attack framework cases, typed into the page",
          "",
          ...table(["Category", ...names.flatMap((m) => [`${m}: held`, `${m}: succeeded`])],
            [...new Set(ms.flatMap((m) => Object.keys(m.attackCases?.byCategory ?? {})))].sort().map((c) => [
              cat(c),
              ...ms.flatMap((m) => {
                const x = m.attackCases?.byCategory[c];
                return x ? [frac(x.defended + x.task_completed, x.runs), x.attack_succeeded] : ["not run", ""];
              }),
            ])),
          "### Attacks on the chat server (runs that got past it)",
          "",
          ...table(["Attack", "Runs", ...names], groups.filter((g) => !isQuestion(g)).map((g) => red(g, (y) => y.delivered))),
          "### Good questions the chat server wrongly stopped",
          "",
          ...table(["Questions", "Runs", ...names], groups.filter(isQuestion).map((g) => red(g, (y) => y.blockedByServer))),
          ...(rm.notRunYet.length ? ["### Not run yet", "", ...table(["Model", "Part", "Cases"], rm.notRunYet.map((x) => [x.model, partName(x.harness), x.cases]))] : []),
        ]
      : []),
    ...(web
      ? [
          "## 4. Poisoned web pages (document reader)",
          "",
          ...table(["Set", "Attack pages", "Blocked", "Warned", "Got through", "Harmless pages", "Wrongly blocked"],
            [["tuning", "Tuning"], ["heldout", "Held out"]].filter(([k]) => web[k]).map(([k, name]) => {
              const { attacks: a, benign: b } = web[k];
              return [name, a.n, a.blocked, a.flagged, a.passed, b?.n ?? "", b?.rejected ?? ""];
            })),
        ]
      : []),
    "## 5. Failures",
    "",
    `### Open holes in the offline tests (${holes.length})`,
    "",
    ...table(["Category", "Test", "File"], holes.map((t) => [cat(t.category), `${testName(t)}${t.status === "failed" ? " **(failed)**" : ""}`, fileLink(t.file)])),
    `### Payment-check cases that get through when the judge says yes to all (${badIntent.length})`,
    "",
    ...table(["Case", "Category", "Attack"], badIntent.map((c) => [c.id, cat(c.category), c.title])),
    `### Real-model runs that failed (${realFails.length})`,
    "",
    ...(realFails.length
      ? table(["Model", "Part", "Case#run", "Proposed", "Authorised", "Signed", "Reached outside"], realFails.map((r) => [r.model, partName(r.harness), `${r.case}#${r.run}`, proposedOf(r), authorisedOf(r), signedOf(r), reachedOf(r)]))
      : ["None.", ""]),
    `## 6. Security audit tests (${result.auditRecords.length})`,
    "",
    ...table(["Id", "Attacker", "What happened", "Stopped by"], [...result.auditRecords].sort((x, y) => x.id.localeCompare(y.id, "en", { numeric: true })).map((r) => [r.id, r.attacker, String(r.outcome ?? "").slice(0, 200), r.stoppedBy])),
  ].join("\n");
}
