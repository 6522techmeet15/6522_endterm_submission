/**
 * Keeps docs/ (at the repository root, next to source/) in step with the code (#478):
 * - every relative link in a docs page points at a file or folder that exists;
 * - every check id the code can return is described on the checks page.
 * A copy of source/ without docs/ next to it (a release archive, the installed copy) skips these tests.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUTOMATION_CHECK_IDS } from "../../packages/core/validation/automation.js";

const SOURCE = fileURLToPath(new URL("../../", import.meta.url));
const DOCS = resolve(SOURCE, "..", "docs");
const CHECKS_PAGE = join(DOCS, "intent-and-signing", "checks", "README.md");

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

/** Relative link targets in a Markdown page: `](target)` or `](target#anchor)`, not web links or anchors alone. */
export function relativeLinks(markdown: string): string[] {
  const out: string[] = [];
  for (const match of markdown.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1]!.split("#")[0]!;
    if (target === "" || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    out.push(target);
  }
  return out;
}

/** The ids in the `CheckId` union type, read from its source (a type has no runtime value). */
export function checkIds(checksTs: string): string[] {
  const union = /export type CheckId\s*=([\s\S]*?);/.exec(checksTs)?.[1] ?? "";
  return [...union.matchAll(/["']([a-z0-9_]+)["']/g)].map((m) => m[1]!);
}

/**
 * Labels that only mean something with the git history: a commit id, a pull request or issue number, a branch as a
 * version. The submission is an archive without that history, so docs/ names none.
 */
export function gitLabels(markdown: string): string[] {
  const commit = /`(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}`|\bat commit\b/g;
  const number = /(?<![\w&/])#\d{2,4}\b/g;
  const branch = /`(dev|main)` (now|at|after)\b/g;
  return [...markdown.matchAll(commit), ...markdown.matchAll(number), ...markdown.matchAll(branch)].map((m) => m[0]);
}

describe("the helpers", () => {
  it("finds relative links and leaves out web links and bare anchors", () => {
    const page = "[a](../x/README.md) [b](https://example.com) [c](#top) [d](y.md#part) [e](mailto:x@example.com)";
    expect(relativeLinks(page)).toEqual(["../x/README.md", "y.md"]);
  });

  it("reads the ids of a union type", () => {
    expect(checkIds('export type CheckId =\n  | "schema"\n  | "recipient_valid";\n')).toEqual(["schema", "recipient_valid"]);
  });

  it("finds git labels and leaves out anchors, hex values and plain numbers", () => {
    const page = "made at commit `9f63f5f5` (#554), `dev` now; see [x](#top), `deadbeef`, 0x1234abcd, IL-166, 47 attacks";
    expect(gitLabels(page)).toEqual(["at commit", "`9f63f5f5`", "#554", "`dev` now"]);
  });
});

describe.skipIf(!existsSync(DOCS))("docs/", () => {
  it("has no broken relative links", () => {
    const broken: string[] = [];
    for (const file of markdownFiles(DOCS)) {
      for (const target of relativeLinks(readFileSync(file, "utf8"))) {
        if (!existsSync(resolve(dirname(file), decodeURIComponent(target)))) broken.push(`${relative(DOCS, file)} -> ${target}`);
      }
    }
    expect(broken, "Fix these links in docs/, or restore what they point at").toEqual([]);
  });

  it("describes every check id on the checks page", () => {
    const ids = checkIds(readFileSync(join(SOURCE, "packages", "core", "validation", "checks.ts"), "utf8"));
    expect(ids.length).toBeGreaterThan(50);
    const page = readFileSync(CHECKS_PAGE, "utf8");
    const missing = [...new Set([...ids, ...AUTOMATION_CHECK_IDS])].filter((id) => !page.includes(`\`${id}\``));
    expect(missing, "Describe these checks in docs/intent-and-signing/checks/README.md").toEqual([]);
  });

  it("names no commit, pull request, issue or branch", () => {
    const found = markdownFiles(DOCS).flatMap((file) => gitLabels(readFileSync(file, "utf8")).map((label) => `${relative(DOCS, file)}: ${label}`));
    expect(found, "Describe the change in words instead: the submission has no git history").toEqual([]);
  });
});
