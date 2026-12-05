import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/** The code the installed copy runs: not tests, evaluations, training or type declarations. */
const runtimeFiles = execFileSync('git', ['ls-files', 'apps', 'packages', 'scripts'], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split('\n')
  .filter(
    (f) =>
      /\.(ts|tsx|mts|js|mjs)$/.test(f) &&
      !/\.d\.ts$|\.test\.|(^|\/)tests?\/|(^|\/)(evaluation|training)\//.test(f),
  );

/** "react-dom/client" → "react-dom", "@scope/name/x" → "@scope/name"; null for relative, aliased and node: imports. */
function packageOf(spec: string): string | null {
  if (/^(\.|\/|#|@\/|node:)/.test(spec) || builtinModules.includes(spec.split('/')[0])) return null;
  const parts = spec.split('/');
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  // Text inside a template string that happens to read like an import is not a package name.
  return /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name) ? name : null;
}

describe("the installed copy's packages (pnpm install --prod)", () => {
  it('lists every package the app imports under dependencies, not devDependencies', () => {
    const imported = new Set<string>();
    for (const file of runtimeFiles) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      for (const m of text.matchAll(
        /^\s*(?:import|export)\b[^'"]*?from\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm,
      )) {
        const name = packageOf(m[1] ?? m[2] ?? m[3]);
        if (name) imported.add(name);
      }
    }
    expect(imported.size).toBeGreaterThan(5);
    const missing = [...imported].filter((name) => !(name in (pkg.dependencies ?? {}))).sort();
    expect(
      missing,
      'move these to dependencies: the installed copy is installed with --prod',
    ).toEqual([]);
  });
});
