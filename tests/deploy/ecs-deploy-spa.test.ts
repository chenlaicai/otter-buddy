import { execFile } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const run = promisify(execFile);
const validHtml = '<!doctype html><div id="root"></div><script type="module" crossorigin src="/assets/main-A.js"></script>';

function reply(response: ServerResponse, status: number, type: string, body: string) {
  response.writeHead(status, { 'content-type': type });
  response.end(body);
}

function serveFixture(mode: string, requests: string[]) {
  return createServer((request, response) => {
    const path = request.url ?? '';
    requests.push(path);
    if (path === '/api/ping') return reply(response, 200, 'application/json', '{"ok":true}');
    if (path === '/' && mode === 'home404') return reply(response, 404, 'text/html', validHtml);
    if (path === '/' && mode === 'arbitrary200') return reply(response, 200, 'text/html', '<h1>placeholder</h1>');
    if (path === '/' && mode === 'external') {
      return reply(response, 200, 'text/html', validHtml.replace('/assets/main-A.js', '//127.0.0.1:1/assets/main-A.js'));
    }
    if (path === '/') return reply(response, 200, 'text/html', validHtml);
    if (mode === 'asset404') return reply(response, 404, 'text/plain', 'missing');
    if (mode === 'fallback') return reply(response, 200, 'text/html', validHtml);
    if (mode === 'wrong-body') return reply(response, 200, 'text/javascript', validHtml);
    if (mode === 'redirect') {
      response.writeHead(302, { location: '/never-fetch' });
      return response.end();
    }
    return reply(response, 200, 'text/javascript', 'console.log("fixture");');
  });
}

function createFixture(dir: string, origin: string, mode: string) {
  mkdirSync(join(dir, 'deploy/ecs'), { recursive: true });
  mkdirSync(join(dir, 'web/dist/assets'), { recursive: true });
  copyFileSync('deploy/ecs/deploy.sh', join(dir, 'deploy/ecs/deploy.sh'));
  const probe = readFileSync('deploy/ecs/check-spa.mjs', 'utf8');
  writeFileSync(join(dir, 'deploy/ecs/check-spa.mjs'), probe.replace('http://127.0.0.1:3000', origin));
  writeFileSync(join(dir, 'index.fixture'), validHtml);
  if (mode === 'stale') {
    writeFileSync(join(dir, 'web/dist/index.html'), validHtml);
    writeFileSync(join(dir, 'web/dist/assets/main-A.js'), 'stale');
  }
  const stub = (name: string, source: string) => writeFileSync(join(dir, name), `#!/bin/bash\nset -eu\n${source}\n`, { mode: 0o700 });
  stub('npm', `echo "npm $*" >> trace
case "$*" in
  'run build') exit 0 ;;
  '--prefix web ci --include=dev') [ "$MODE" != ci-failed ] ;;
  '--prefix web run build')
    case "$MODE" in failed) exit 19 ;; stale) exit 0 ;; esac
    mkdir -p web/dist/assets
    if [ "$MODE" = empty ]; then : > web/dist/index.html; exit 0; fi
    cp index.fixture web/dist/index.html
    if [ "$MODE" != missing-js ]; then echo 'fresh js' > web/dist/assets/main-A.js; fi ;;
  *) exit 98 ;;
esac`);
  stub('tar', `echo 'tar' >> trace
if [ -f web/dist/assets/main-A.js ]; then cat web/dist/assets/main-A.js; fi`);
  stub('helper', `case "$1" in
  'set -eu'*) exit 0 ;;
  'cat > '*) echo transfer >> trace; cat > transferred ;;
  'cd /opt/otter-buddy'*)
    # Never run the remote installation or restart prefix. Execute only its readiness loop.
    case "$1" in *'deadline='*) tail="deadline=\${1#*deadline=}" ;; *) exit 97 ;; esac
    tail="$(printf '%s' "$tail" | sed -e 's|/opt/node24/bin/node|node|g')"
    seq() { echo 1; } # one attempt in the fixture, same probe logic
    sleep() { :; }
    export -f seq sleep
    exec bash -c "$tail" ;;
  *) exit 96 ;;
esac`);
  stub('curl', `case "$*" in
  '-fsS --max-time 2 http://127.0.0.1:3000/api/ping') exec /usr/bin/curl -fsS --max-time 2 "$ORIGIN/api/ping" ;;
  *) exit 93 ;;
esac`);
  stub('ssh', 'exit 95');
  stub('sudo', 'exit 94');
  return { ...process.env, PATH: `${dir}:${process.env.PATH}`, DEPLOY_KEY: join(dir, 'helper'), ORIGIN: origin, MODE: mode };
}

test.each([
  ['success', true, 'ready'],
  ['failed', false, 'local'],
  ['ci-failed', false, 'local'],
  ['stale', false, 'local'],
  ['empty', false, 'local'],
  ['missing-js', false, 'local'],
  ['home404', false, 'home'],
  ['arbitrary200', false, 'home'],
  ['external', false, 'home'],
  ['asset404', false, 'asset'],
  ['fallback', false, 'asset'],
  ['wrong-body', false, 'asset'],
  ['redirect', false, 'asset'],
] as const)('ECS SPA release guard: %s', async (mode, success, phase) => {
  const requests: string[] = [];
  const server = serveFixture(mode, requests);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('fixture has no port');
  const origin = `http://127.0.0.1:${address.port}`;
  const dir = mkdtempSync(join(tmpdir(), 'ecs-spa-'));
  try {
    const env = createFixture(dir, origin, mode);
    const deployment = run('bash', [resolve(dir, 'deploy/ecs/deploy.sh')], { cwd: dir, env, timeout: 12_000 });
    if (success) {
      expect((await deployment).stdout).toContain('中枢回环就绪');
      expect(readFileSync(join(dir, 'transferred'), 'utf8')).toBe('fresh js\n');
    } else {
      await expect(deployment).rejects.toMatchObject({
        code: mode === 'failed' ? 19 : 1, stdout: expect.not.stringContaining('中枢回环就绪'),
      });
    }
    const trace = readFileSync(join(dir, 'trace'), 'utf8');
    expect(trace).toContain('npm --prefix web ci --include=dev');
    if (phase === 'local') {
      expect(trace).not.toMatch(/tar|transfer/);
      expect(requests).toEqual([]);
    } else {
      expect(trace).toMatch(/npm --prefix web run build\n(?:tar\ntransfer|transfer\ntar)/);
      expect(requests).toEqual(phase === 'home' ? ['/api/ping', '/'] : ['/api/ping', '/', '/assets/main-A.js']);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
