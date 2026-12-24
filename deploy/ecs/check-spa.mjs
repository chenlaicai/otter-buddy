// Shared check for Vite's generated SPA entry; remote requests never leave hub loopback.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const loopback = 'http://127.0.0.1:3000';
const entryPath = /^\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}\.js$/;

// This is a closed grammar for the generated Vite document, not an HTML parser.
// Consume the entire document in order. Only the listed head children and a
// single body mount are supported, so an entry cannot appear in another context.
const indexContract = [
  /<!DOCTYPE html>/, /<html lang="zh-CN">/, /<head>/,
  /<meta charset="UTF-8">/, /<meta name="viewport" content="width=device-width, initial-scale=1.0">/,
  /<script>(?:[^<]|<=)*<\/script>/, /<link rel="icon" type="image\/png" href="\/otter-icon\.png">/,
  /<title>[^<&]*<\/title>/,
  /<script type="module" crossorigin src="(\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}\.js)"><\/script>/,
  /<link rel="stylesheet" crossorigin href="\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}\.css">/,
  /<\/head>/, /<body class="[A-Za-z0-9 -]+">/, /<div id="root"><\/div>/, /<\/body>/, /<\/html>/,
];
const indexPattern = new RegExp('^[ \\t\\r\\n]*' + indexContract.map(part => part.source).join('[ \\t\\r\\n]*') + '[ \\t\\r\\n]*$', 'i');

function entryAsset(html) {
  const src = indexPattern.exec(html)?.[1];
  if (!src || !entryPath.test(src)) throw new Error('SPA index does not match the generated Vite document contract');
  return src;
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
  const html = readRegularFile(`${root}/index.html`);
  const src = entryAsset(html.toString('utf8'));
  const bytes = readRegularFile(`${root}${src}`);
  checkScript(bytes);
  console.log(`${digest(html)}:${digest(bytes)}:${src}`);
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
  const [expectedHtml, expectedDigest, expectedSrc, extra] = (fingerprint ?? '').split(':');
  if (!/^[a-f0-9]{64}$/.test(expectedHtml) || !/^[a-f0-9]{64}$/.test(expectedDigest ?? '') || !entryPath.test(expectedSrc ?? '') || extra !== undefined) {
    throw new Error('Invalid expected SPA fingerprint');
  }
  const signal = globalThis.AbortSignal.timeout(3_500);
  const ping = await get('/api/ping', /^application\/json(?:\s*;|$)/i, signal);
  if (JSON.parse(ping.toString('utf8'))?.ok !== true) throw new Error('/api/ping: expected JSON ok === true');
  const html = await get('/', /^text\/html(?:\s*;|$)/i, signal);
  if (digest(html) !== expectedHtml) throw new Error('SPA index SHA-256 differs from this build');
  const bytes = await get(expectedSrc, /^(?:text|application)\/(?:java|ecma)script(?:\s*;|$)/i, signal);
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
