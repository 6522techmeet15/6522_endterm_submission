#!/usr/bin/env node
/* global process, console */
/**
 * Checks that error messages added by a commit or a push say what failed and how to fix it, in plain words.
 * Only added lines are read, so it is cheap and runs from git hooks, never while editing.
 *
 *   node scripts/repo/check-error-messages.mjs --staged          (pre-commit)
 *   node scripts/repo/check-error-messages.mjs --range A..B      (pre-push)
 *   node scripts/repo/check-error-messages.mjs --worktree        (uncommitted changes, to check before committing)
 *
 * Exit code 1 when a problem is found; each problem says what is wrong and how to fix it.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const OPT_OUT = "error-message-ok";

/** Words a user should never have to understand. */
const JARGON = /\b(intent|schema|revalidat\w*|deterministic|baseline|digest|payload|nonce|calldata|wei|rpc|eip-?\d+|undefined|null|nan|exception|stack trace|awaiting_user_approval|rejected_by_checks|wallet_requested)\b/i;

/** A next step for the user, or a plain statement that there is none. */
const NEXT_STEP =
  /\b(try|ask|check|switch|connect|add|use|send|approve|confirm|install|enable|reload|restart|update|open|wait|upload|type|choose|pick|set|tick|press|unlock|cancel|speed|compare|read|turn|propose|close|finish|do not|don't|cannot|can't|until|instead|first|only|give|remove|fix|rename|delete|download|save|install|top|grant|reject)\b/i;

/** Raw error text pasted into a message. */
const RAW_ERROR = /\$\{\s*(err|error|e|cause|ex|exc)\s*(\.\s*message|\.\s*toString\(\)|\s*\})|String\(\s*(err|error|e|exc)\s*\)|JSON\.stringify\(\s*(err|error|e)\b|\{(err|error|e|exc)\}|str\(\s*(err|error|e|exc)\s*\)/;

/** A line that builds a user-facing failure message. `.fail(` is the access controller's ledger.fail(). */
const ERROR_CONTEXT = /AccessLayerError\(|["']fail["']|[#.]fail\(|\bnew Error\(|["']error["']\s*:|\berror\s*:\s*[{`"']|\breason\s*:\s*[`"']|\berrors?\.push\(|[A-Z][A-Z0-9_]*(MESSAGE|_ERROR|_FAILED|UNREACHABLE|UNAVAILABLE|UNREADABLE|REFUSED)\b\s*[:=]|HttpError\(|raise \w*Error\(/;
const PASS_CONTEXT = /["'](pass|skipped)["']/;
/**
 * Files that hold nothing but user-facing messages: every full sentence there is checked, not only one
 * next to an error. Word fragments used inside other messages ("waiting for your approval") start in
 * lower case and are left alone.
 */
const MESSAGE_FILES = /(^|\/)packages\/core\/controller\/messages\.ts$/;

const STRING_LITERAL = /`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;

/** True for a literal made of words for a person (not an id, a code or a single word). */
function looksLikeSentence(text) {
  const plain = text.replace(/\$\{[^}]*\}/g, "X").trim();
  if (!/^[A-Za-z]/.test(plain) || /^[A-Z0-9_]+$/.test(plain) || /^[a-z]+(\.[a-z]+)+$/.test(plain)) return false;
  return /\s/.test(plain) || /[.!?]$/.test(plain);
}

/**
 * Problems with one message. `raw` is the literal without quotes; interpolations count as words.
 * Returns an array of { problem, fix }.
 */
export function messageProblems(raw) {
  const text = raw.replace(/\$\{[^}]*\}/g, "X").replace(/\{[a-z_]+\}/g, "X").trim();
  const problems = [];
  if (/^[a-z]/.test(text)) problems.push({ problem: "does not start with a capital letter", fix: "write full sentences" });
  if (!/[.!?]$/.test(text) && !/\$\{[^}]*\}\s*$/.test(raw.trim())) {
    problems.push({ problem: "does not end with a full stop", fix: "write full sentences" });
  }
  if (text.split(/\s+/).length < 6) {
    problems.push({ problem: "is too short to say what failed and what to do", fix: "add what the user can do, or say that it cannot be fixed" });
  }
  // A message that starts or ends with another message (an interpolated constant) may get its next step there.
  const composed = /^\s*\$\{[^}]*\}/.test(raw) || /\$\{[^}]*\}\s*$/.test(raw);
  if (!NEXT_STEP.test(text) && !composed) {
    problems.push({ problem: "does not say what the user can do", fix: "add the next step, or say plainly that it cannot be fixed" });
  }
  const jargon = text.match(JARGON);
  if (jargon) problems.push({ problem: `uses the internal word "${jargon[0]}"`, fix: "use plain words a user knows" });
  return problems;
}

/**
 * Problems in a list of added lines: [{ file, line, text }]. Lines of one file are in order.
 * Returns [{ file, line, message, problem, fix }].
 */
export function checkAddedLines(added) {
  const out = [];
  for (let i = 0; i < added.length; i++) {
    const { file, line, text } = added[i];
    const previous = i > 0 && added[i - 1].file === file && added[i - 1].line === line - 1 ? added[i - 1].text : "";
    if (text.includes(OPT_OUT) || previous.includes(OPT_OUT)) continue;

    // Context: this line and up to three added lines right above it, stopping at another message.
    let context = text;
    for (let j = i - 1, expected = line - 1; j >= 0 && i - j <= 3; j--, expected--) {
      const above = added[j];
      if (above.file !== file || above.line !== expected) break;
      context = `${above.text}\n${context}`;
      if (above.text.match(STRING_LITERAL)?.some((s) => looksLikeSentence(s.slice(1, -1)))) break;
    }
    if (context.includes(OPT_OUT)) continue;
    const messageFile = MESSAGE_FILES.test(file);
    if (!messageFile && (!ERROR_CONTEXT.test(context) || PASS_CONTEXT.test(text) || (PASS_CONTEXT.test(context) && !/["']fail["']/.test(context)))) continue;

    if (RAW_ERROR.test(text)) {
      out.push({ file, line, message: text.trim(), problem: "shows raw error text", fix: "map the error to your own wording (fromProviderError / toErrorInfo)" });
    }
    for (const match of text.matchAll(STRING_LITERAL)) {
      const raw = match[0].slice(1, -1);
      if (!looksLikeSentence(raw)) continue;
      if (messageFile && (!/^[A-Z$]/.test(raw) || /^\s*(\/\/|\/?\*)/.test(text))) continue;
      // A part of a message split over lines ("first part " + ...) ends with a space: only its words are checked.
      const part = /\s$/.test(raw);
      for (const p of messageProblems(raw)) {
        if (part && !p.problem.startsWith("uses")) continue;
        out.push({ file, line, message: raw, ...p });
      }
    }
  }
  return out;
}

/** Added lines of .ts/.mjs/.py source files (tests excluded) from a unified diff with -U0. */
export function parseAddedLines(diff) {
  const added = [];
  let file = null;
  let line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) {
      const path = row.slice(4).replace(/^b\//, "");
      file = /\.(ts|mjs|py)$/.test(path) && !/(\.test\.|(^|\/)tests?\/|test_|\/mocks?\/)/.test(path) && !/(^|\/)scripts\/repo\/check-error-messages/.test(path) ? path : null;
    } else if (row.startsWith("@@")) {
      line = Number(row.match(/\+(\d+)/)?.[1] ?? 0);
    } else if (file && row.startsWith("+")) {
      added.push({ file, line, text: row.slice(1) });
      line++;
    }
  }
  return added;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** True while a merge is being committed (MERGE_HEAD exists). */
function isMerging() {
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Diffs for the commits of a push that no remote branch has yet. A plain commit is its own diff; a
 * merge is compared with the branch it brought in (its second parent), which leaves this author's
 * side and the conflict resolutions.
 */
function rangeDiffs(range) {
  const commits = git(["rev-list", range, "--not", "--remotes"]).split("\n").filter(Boolean);
  return commits.map((commit) => {
    const parents = git(["rev-list", "--parents", "-n", "1", commit]).trim().split(" ").slice(1);
    return parents.length > 1 ? ["diff", `${commit}^2`, commit] : ["diff", `${commit}^`, commit];
  });
}

/** The same message can be reported by a commit and by a later merge; show it once. */
function dedupe(problems) {
  const seen = new Set();
  return problems.filter((p) => {
    const key = `${p.file}\u0000${p.message}\u0000${p.problem}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function main(argv) {
  const staged = argv.includes("--staged");
  const worktree = argv.includes("--worktree");
  const rangeIndex = argv.indexOf("--range");
  const range = rangeIndex >= 0 ? argv[rangeIndex + 1] : undefined;
  if (!staged && !range && !worktree) {
    console.error("Usage: check-error-messages.mjs --staged | --worktree | --range <base>..<head>");
    return 2;
  }
  // Each diff holds only lines this author is adding. Lines that arrive from another branch through a
  // merge were checked (or reviewed) there, so they are left out: merging dev must not be blocked.
  const diffs = staged
    ? [["diff", "--cached", ...(isMerging() ? ["MERGE_HEAD"] : [])]]
    : worktree
      ? [["diff", "HEAD"]]
      : rangeDiffs(range);
  const added = [];
  for (const args of diffs) {
    added.push(...parseAddedLines(git([...args, "-U0", "--diff-filter=AM"])));
  }
  const problems = dedupe(checkAddedLines(added));

  if (problems.length === 0) return 0;
  console.error(`\nError message check: ${problems.length} problem(s).\n`);
  for (const p of problems) {
    const where = p.line ? `${p.file}:${p.line}` : p.file;
    const shown = p.message.length > 140 ? `${p.message.slice(0, 137)}...` : p.message;
    console.error(`  ${where}\n    "${shown}"\n    ${p.problem}: ${p.fix}.\n`);
  }
  console.error(`If a message is only for the model or a developer, add "${OPT_OUT}: <why>" in a comment on the line above the statement.\n`);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main(process.argv.slice(2)));
