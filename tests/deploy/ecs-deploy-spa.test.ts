import { execFile } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const run = promisify(execFile);
const validJs = 'export const fixture = 1; throw new Error("must never execute");';
const invalidJs = 'export const = ;';
const validHtml = readFileSync('tests/deploy/ecs-spa-index.fixture.html', 'utf8');
const inertHtml = validHtml.replace(/<script type="module"[^<]*<\/script>/, '<template>$&</template>');

function reply(response: ServerResponse, status: number, type: string, body: string) {
  response.writeHead(status, { 'content-type': type });
  response.end(body);
}

function replyPing(response: ServerResponse, mode: string) {
  if (mode === 'api302') {
    response.writeHead(302, { location: '/never-fetch' });
    return response.end();
  }
  if (mode === 'api-false') return reply(response, 200, 'application/json', '{"ok":"true"}');
  if (mode === 'api-html') return reply(response, 200, 'text/html', '{"ok":true}');
  return reply(response, 200, 'application/json', '{"ok":true}');
}

function replyHome(response: ServerResponse, mode: string) {
  if (mode === 'home404') return reply(response, 404, 'text/html', validHtml);
  if (mode === 'arbitrary200') return reply(response, 200, 'text/html', '<h1>placeholder</h1>');
  if (mode === 'external') {
    return reply(response, 200, 'text/html', validHtml.replace('/assets/main-A.js', '//127.0.0.1:1/assets/main-A.js'));
  }
  if (mode === 'inert-remote') return reply(response, 200, 'text/html', inertHtml);
  if (mode === 'altered-html') return reply(response, 200, 'text/html', `${validHtml}\n`);
  if (mode === 'old-entry') return reply(response, 200, 'text/html', validHtml.replace('main-A.js', 'older.js'));
  return reply(response, 200, 'text/html', validHtml);
}

function serveFixture(mode: string, requests: string[]) {
  return createServer((request, response) => {
    const path = request.url ?? '';
    requests.push(path);
    if (path === '/api/ping') return replyPing(response, mode);
    if (path === '/') return replyHome(response, mode);
    if (mode === 'asset404') return reply(response, 404, 'text/plain', 'missing');
    if (mode === 'fallback') return reply(response, 200, 'text/html', validHtml);
    if (mode === 'wrong-body') return reply(response, 200, 'text/javascript', validHtml);
    if (mode === 'redirect') {
      response.writeHead(302, { location: '/never-fetch' });
      return response.end();
    }
    const body = mode === 'bad-remote-js' ? invalidJs : mode === 'old-bytes' ? 'export const previous = 1;' : validJs;
    return reply(response, 200, 'text/javascript', body);
  });
}

function createFixture(dir: string, origin: string, mode: string) {
  mkdirSync(join(dir, 'deploy/ecs'), { recursive: true });
  mkdirSync(join(dir, 'web/dist/assets'), { recursive: true });
  copyFileSync('deploy/ecs/deploy.sh', join(dir, 'deploy/ecs/deploy.sh'));
  const probe = readFileSync('deploy/ecs/check-spa.mjs', 'utf8');
  const fixtureProbe = mode === 'invalid-fingerprint'
    ? `console.log(${JSON.stringify(`${'a'.repeat(64)}:${'b'.repeat(64)}` + ":/assets/main-A.js' unexpected")})`
    : probe.replace('http://127.0.0.1:3000', origin);
  writeFileSync(join(dir, 'deploy/ecs/check-spa.mjs'), fixtureProbe);
  writeFileSync(join(dir, 'index.fixture'), mode === 'inert-local' ? inertHtml : validHtml);
  writeFileSync(join(dir, 'js.fixture'), mode === 'bad-local-js' ? invalidJs : validJs);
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
    if [ "$MODE" != missing-js ]; then cp js.fixture web/dist/assets/main-A.js; fi ;;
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
    exec bash -c "$tail" ;;
  *) exit 96 ;;
esac`);
  // Inject one-attempt timing through PATH; the helper is invoked with POSIX sh.
  stub('seq', `test "$*" = '1 45'; printf '%s\\n' 1`);
  stub('sleep', 'test "$*" = 2');
  stub('curl', 'exit 93');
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
  ['invalid-fingerprint', false, 'local'],
  ['bad-local-js', false, 'local'],
  ['api302', false, 'api'],
  ['api-false', false, 'api'],
  ['api-html', false, 'api'],
  ['inert-local', false, 'local'],
  ['inert-remote', false, 'home'],
  ['altered-html', false, 'home'],
  ['old-entry', false, 'home'],
  ['bad-remote-js', false, 'asset'],
  ['old-bytes', false, 'asset'],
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
      expect(readFileSync(join(dir, 'transferred'), 'utf8')).toBe(validJs);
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
      expect(requests).toEqual(phase === 'api' ? ['/api/ping'] : phase === 'home' ? ['/api/ping', '/'] : ['/api/ping', '/', '/assets/main-A.js']);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
