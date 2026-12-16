import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

test('sweep scans only OtterBuddy by default and by explicit selection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'otter-sweep-'));
  try {
    const root = join(dir, 'otter-buddy');
    const formerExternal = join(dir, 'others/colink');
    mkdirSync(root);
    mkdirSync(formerExternal, { recursive: true });
    const source = readFileSync('scripts/service-lifecycle-sweep.sh', 'utf8');
    expect(source).not.toMatch(/colink/i);
    const script = join(dir, 'sweep');
    // Relocate the known roots in the fixture; never inspect host processes or the main tree.
    writeFileSync(script, source.replaceAll('/Users/orca/ai/', `${dir}/`));
    writeFileSync(join(dir, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const run = (...args: string[]) => spawnSync('bash', [script, ...args], {
      cwd: dir, encoding: 'utf8', timeout: 5_000, env: { PATH: `${dir}:/usr/bin:/bin` },
    });
    for (const args of [[], ['--project', 'otter-buddy']]) {
      const result = run(...args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr.match(/^Scanning project:.*$/gm)).toEqual([`Scanning project: otter-buddy (${root})`]);
    }
    const rejected = run('--project', 'colink');
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('Unknown project: colink (known: otter-buddy)');
    expect(rejected.stderr).not.toContain('Scanning project:');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
