#!/usr/bin/env node
/**
 * Reminders for follow-up work that must not be forgotten when two lines of work meet. Run from
 * `.githooks/pre-push` (and by hand: `node scripts/repo/check-followups.mjs`). It only prints; it never
 * blocks a push, so it is safe on every branch.
 *
 * Each rule looks at the working tree (from the repo root: `git rev-parse --show-toplevel`) and prints
 * its message when the old pattern is still there.
 */
import process from "node:process";

/** None pending now. Add `{ id, applies, message }` entries here. */
/** @type {{ id: string, applies: () => boolean, message: string }[]} */
export const RULES = [];

export function pendingFollowups() {
  return RULES.filter((r) => {
    try {
      return r.applies();
    } catch {
      return false;
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const rule of pendingFollowups()) process.stderr.write(`\n${rule.message}\n\n`);
}
