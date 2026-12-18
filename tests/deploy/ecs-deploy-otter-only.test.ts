import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    mkdirSync(join(dir, 'deploy/ecs'), { recursive: true });
    copyFileSync('deploy/ecs/check-spa.mjs', join(dir, 'deploy/ecs/check-spa.mjs'));
    copyFileSync('tests/deploy/ecs-spa-index.fixture.html', join(dir, 'index.fixture'));
    writeFileSync(join(dir, 'npm'), `#!/bin/sh
set -eu
case "$*" in
  'run build'|'--prefix web ci --include=dev') ;;
  '--prefix web run build')
    mkdir -p web/dist/assets
    cp index.fixture web/dist/index.html
    echo 'console.log("fixture")' > web/dist/assets/main-A.js ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(dir, 'tar'), '#!/bin/sh\nprintf archive-fixture\n', { mode: 0o700 });
    expect(existsSync('extensions/colink-agent-app/package.json')).toBe(false);
    const result = spawnSync('bash', [resolve('deploy/ecs/deploy.sh')], {
      cwd: dir, encoding: 'utf8', timeout: 12_000,
      env: { PATH: `${dir}:${process.env.PATH}`, TRACE: trace, DEPLOY_KEY: helper },
    });
    expect(result.status, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`).toBe(0);
    const remote = readFileSync(trace, 'utf8');
    expect(remote).toContain('/etc/otter-buddy.env');
    expect(remote).toContain('/opt/otter-buddy/deploy/ecs/otter-buddy.service');
    expect(remote).toContain('/var/lib/otter-buddy/config.yaml');
    expect(remote).toContain('npm ci --omit=dev');
    expect(remote.match(/systemctl restart [\w-]+/g)).toEqual(['systemctl restart otter-buddy']);
    expect(remote).toMatch(/check-spa\.mjs probe '[a-f0-9]{64}:[a-f0-9]{64}:\/assets\/main-A\.js'/);
    expect(remote).not.toMatch(/colink|31130|31131|manifest\.json/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
