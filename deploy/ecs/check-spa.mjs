// Shared check for Vite's generated SPA entry; remote requests never leave hub loopback.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const loopback = 'http://127.0.0.1:3000';
const entryPath = /^\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.js$/;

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

function checkScript(body) {
  if (!body.trim() || body.trimStart().startsWith('<')) throw new Error('SPA module is empty or HTML, not JavaScript');
}

function artifact() {
  const root = resolve(realpathSync('.'), 'web/dist');
  const src = entryAsset(readRegularFile(`${root}/index.html`));
  checkScript(readRegularFile(`${root}${src}`));
}

function readRegularFile(path) {
  if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error(`Not a regular build artifact: ${path}`);
  return readFileSync(path, 'utf8');
}

async function get(path, contentType, signal) {
  const response = await fetch(`${loopback}${path}`, { redirect: 'error', signal });
  if (response.status !== 200 || !contentType.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error(`${path}: invalid status or content-type (HTTP ${response.status})`);
  }
  return response.text();
}

async function probe() {
  // One timeout for both responses, including bodies; the deploy loop owns retries.
  const signal = globalThis.AbortSignal.timeout(1_500);
  const html = await get('/', /^text\/html(?:\s*;|$)/i, signal);
  const src = entryAsset(html);
  checkScript(await get(src, /^(?:text|application)\/(?:java|ecma)script(?:\s*;|$)/i, signal));
}

try {
  if (process.argv[2] === 'artifact') artifact();
  else if (process.argv[2] === 'probe') await probe();
  else throw new Error('Expected artifact or probe');
} catch (error) {
  console.error(`SPA check failed: ${error.message}`);
  process.exitCode = 1;
}
