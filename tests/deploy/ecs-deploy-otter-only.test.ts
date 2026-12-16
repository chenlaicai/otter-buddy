import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

test('ECS deployment packages and restarts only OtterBuddy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ecs-otter-only-'));
  try {
    const helper = join(dir, 'ssh-stub');
    const trace = join(dir, 'trace');
    // Capture but never execute remote commands; consume tar input only for the transfer call.
    writeFileSync(helper, `printf '%s\n' "$1" >> "$TRACE"
case "$1" in 'cat > '*) cat >/dev/null ;; esac
`);
    writeFileSync(join(dir, 'npm'), '#!/bin/sh\ntest "$1 $2" = "run build"\n', { mode: 0o700 });
    writeFileSync(join(dir, 'tar'), '#!/bin/sh\nprintf archive-fixture\n', { mode: 0o700 });
    expect(existsSync('extensions/colink-agent-app/package.json')).toBe(false);
    const result = spawnSync('bash', [resolve('deploy/ecs/deploy.sh')], {
      cwd: dir, encoding: 'utf8', timeout: 5_000,
      env: { PATH: `${dir}:/usr/bin:/bin`, TRACE: trace, DEPLOY_KEY: helper },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const remote = readFileSync(trace, 'utf8');
    expect(remote).toContain('/etc/otter-buddy.env');
    expect(remote).toContain('/opt/otter-buddy/deploy/ecs/otter-buddy.service');
    expect(remote).toContain('/var/lib/otter-buddy/config.yaml');
    expect(remote).toContain('npm ci --omit=dev');
    expect(remote.match(/systemctl restart [\w-]+/g)).toEqual(['systemctl restart otter-buddy']);
    expect(remote).toContain('http://127.0.0.1:3000/api/ping');
    expect(remote).not.toMatch(/colink|31130|31131|manifest\.json/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
