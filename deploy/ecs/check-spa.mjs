// Shared check for Vite's generated SPA entry; remote requests never leave hub loopback.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const loopback = 'http://127.0.0.1:3000';
const entryPath = /^\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}\.js$/;

function entryAsset(html) {
  // Match the generated index contract, not general-purpose HTML. Strip comments and
  // match complete script elements so inline script text can't supply a src attribute.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  if (!/<div\s+id=["']root["']\s*>/i.test(markup)) throw new Error('SPA #root mount missing');
  for (const [, attrs] of markup.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi)) {
    const attributes = [...attrs.matchAll(/\s+([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)];
    const attribute = name => attributes.find(([, key]) => key.toLowerCase() === name)?.slice(2).find(value => value !== undefined);
    const src = attribute('src');
    if (attribute('type') === 'module' && src && entryPath.test(src)) return src;
  }
  throw new Error('SPA module entry missing (expected /assets/*.js)');
}

function checkScript(bytes) {
  const source = bytes.toString('utf8').trimStart();
  if (!source.trim() || source.startsWith('<')) throw new Error('SPA module is empty or HTML, not JavaScript');
  // Parse as ESM without resolving imports or executing the supplied code.
  const parsed = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: bytes, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2_000, killSignal: 'SIGKILL',
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  if (parsed.error || parsed.status !== 0) throw new Error('SPA module failed ESM syntax check');
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function artifact() {
  const root = resolve(realpathSync('.'), 'web/dist');
  const src = entryAsset(readRegularFile(`${root}/index.html`).toString('utf8'));
  const bytes = readRegularFile(`${root}${src}`);
  checkScript(bytes);
  console.log(`${digest(bytes)}:${src}`);
}

function readRegularFile(path) {
  if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error(`Not a regular build artifact: ${path}`);
  return readFileSync(path);
}

async function get(path, contentType, signal) {
  const response = await fetch(`${loopback}${path}`, { redirect: 'error', signal });
  if (response.status !== 200 || !contentType.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error(`${path}: invalid status or content-type (HTTP ${response.status})`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function probe(fingerprint) {
  const [expectedDigest, expectedSrc, extra] = (fingerprint ?? '').split(':');
  if (!/^[a-f0-9]{64}$/.test(expectedDigest) || !entryPath.test(expectedSrc ?? '') || extra !== undefined) {
    throw new Error('Invalid expected SPA fingerprint');
  }
  const signal = globalThis.AbortSignal.timeout(3_500);
  const ping = await get('/api/ping', /^application\/json(?:\s*;|$)/i, signal);
  if (JSON.parse(ping.toString('utf8'))?.ok !== true) throw new Error('/api/ping: expected JSON ok === true');
  const html = await get('/', /^text\/html(?:\s*;|$)/i, signal);
  const src = entryAsset(html.toString('utf8'));
  if (src !== expectedSrc) throw new Error('SPA module path differs from this build');
  const bytes = await get(src, /^(?:text|application)\/(?:java|ecma)script(?:\s*;|$)/i, signal);
  checkScript(bytes);
  if (digest(bytes) !== expectedDigest) throw new Error('SPA module SHA-256 differs from this build');
}

try {
  if (process.argv[2] === 'artifact') artifact();
  else if (process.argv[2] === 'probe') await probe(process.argv[3]);
  else throw new Error('Expected artifact or probe');
} catch (error) {
  console.error(`SPA check failed: ${error.message}`);
  process.exitCode = 1;
}
