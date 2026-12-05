// pnpm install run without a terminal (#525): it rebuilds node_modules without asking, and a pnpm error that
// is not about the connection is neither tried again nor blamed on the internet.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pnpmInstall, pnpmLocalError } from '../../../scripts/ethps/components.mjs';
import { run } from '../../../scripts/ethps/system.mjs';

vi.spyOn(console, 'log').mockImplementation(() => {});

describe('pnpmLocalError', () => {
  it('names pnpm errors the connection does not cause', () => {
    expect(
      pnpmLocalError(
        ' ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY  Aborted removal of modules directory due to no TTY',
      ),
    ).toBe('ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY');
    expect(
      pnpmLocalError(' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile"'),
    ).toBe('ERR_PNPM_OUTDATED_LOCKFILE');
  });

  it('leaves out network errors and lines without a pnpm error', () => {
    for (const line of [
      ' ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/x: request to … failed, reason: ECONNRESET',
      ' ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/x: Not Found - 404',
      ' ERR_PNPM_TARBALL_INTEGRITY  Got unexpected checksum',
      ' ERR_PNPM_UNABLE_TO_GET_ISSUER_CERT_LOCALLY  request to … failed',
      'Progress: resolved 1, reused 1, downloaded 0, added 1, done',
    ])
      expect(pnpmLocalError(line)).toBe('');
  });
});

describe.skipIf(process.platform === 'win32')('run: onLine', () => {
  it('gets each line the program prints, on both streams', async () => {
    const lines: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(
      await run('sh', ['-c', 'echo one; echo two >&2'], {
        shell: false,
        onLine: (l: string) => lines.push(l),
      }),
    ).toBe(0);
    out.mockRestore();
    err.mockRestore();
    expect(lines.sort()).toEqual(['one', 'two']);
  });
});

// Real pnpm (the repo's version, through Corepack) on a project whose only package is a local folder: no internet needed.
describe.skipIf(process.platform === 'win32')('pnpmInstall', () => {
  let dir = '';
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  const project = () => {
    dir = mkdtempSync(join(tmpdir(), 'ethps-pnpm-'));
    const { packageManager } = JSON.parse(
      readFileSync(join(__dirname, '../../../package.json'), 'utf8'),
    );
    mkdirSync(join(dir, 'dep'));
    writeFileSync(
      join(dir, 'dep', 'package.json'),
      JSON.stringify({ name: 'dep', version: '1.0.0' }),
    );
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'p',
        version: '1.0.0',
        packageManager,
        dependencies: { dep: 'file:./dep' },
      }),
    );
    return dir;
  };
  const quiet = () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    return () => (out.mockRestore(), err.mockRestore());
  };

  it('rebuilds a node_modules pnpm wants to remove, without asking', async () => {
    const cwd = project();
    const restore = quiet();
    const ctx: Record<string, unknown> = {};
    try {
      expect(await pnpmInstall(['--config.virtual-store-dir=node_modules/.old'], cwd, ctx)).toBe(
        true,
      );
      // Another virtual store folder: pnpm must remove node_modules first, which it asks about when it can.
      expect(await pnpmInstall([], cwd, ctx)).toBe(true);
    } finally {
      restore();
    }
    expect(ctx.giveUp).toBeUndefined();
  }, 120_000);

  it('stops after one try on an error the connection does not cause', async () => {
    const cwd = project();
    const restore = quiet();
    const ctx: Record<string, unknown> = {};
    try {
      // No lockfile: --frozen-lockfile fails with ERR_PNPM_NO_LOCKFILE.
      expect(await pnpmInstall(['--frozen-lockfile'], cwd, ctx)).toBe(false);
    } finally {
      restore();
    }
    expect(ctx.giveUp).toBe(true);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toMatch(/own certificates/);
  }, 120_000);
});
