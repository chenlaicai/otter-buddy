#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import { createInterface } from 'node:readline/promises';

const { AbortController, AbortSignal } = globalThis;

// Paste is accepted only in a private TTY. Readline restores the previous TTY mode on close.
async function readRedirect(signal) {
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  const interrupt = new AbortController();
  terminal.once('SIGINT', () => interrupt.abort());
  terminal.once('close', () => interrupt.abort());
  try { return await terminal.question('', { signal: AbortSignal.any([signal, interrupt.signal]) }); }
  finally { terminal.close(); }
}

export async function main(resolveCredentialDir) {
  const [action, name, option, dir, ...extra] = process.argv.slice(2);
  if (!['login', 'list', 'logout'].includes(action) || !name || name.startsWith('-') || extra.length ||
      (option !== undefined && (option !== '--session-dir' || !dir || dir.startsWith('-')))) {
    console.error('Usage: npm run mcp:<login|list|logout> -- <server> [--session-dir <path>]');
    process.exitCode = 1;
    return;
  }
  const [{ readAdminMcpConfig, listOAuthMcpTools }, { oauthIdentity, isTrustedLocalPixso }, { McpOAuthError, McpOAuthStore }, { loginMcp }, { isolatedMcpOAuthDir, nativeMcpDeployment, trustedMacPixsoEnabled }] = await Promise.all([
    import('../dist/src/frameworks/agent/durable-mcp.js'), import('../dist/src/frameworks/agent/mcp-oauth-http.js'),
    import('../dist/src/frameworks/agent/mcp-oauth-store.js'), import('../dist/src/frameworks/agent/mcp-oauth-login.js'),
    import('../dist/src/frameworks/agent/mcp-oauth-deployment.js'),
  ]).catch(() => { throw new Error('build'); });
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const milliseconds = action === 'login' ? 300_000 : 3000;
  const deadline = { at: performance.now() + milliseconds, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(milliseconds)]) };
  try {
    const trustedPixso = !resolveCredentialDir && trustedMacPixsoEnabled();
    const sessionDir = path.resolve(dir ?? (process.platform === 'linux' ? '/data/sessions' : './data/sessions'));
    const credentialDir = trustedPixso ? sessionDir : (resolveCredentialDir ?? isolatedMcpOAuthDir)();
    if (!credentialDir) throw new McpOAuthError('isolation');
    const entries = await readAdminMcpConfig(sessionDir).catch(() => { throw new McpOAuthError('config'); });
    const entry = entries.find(server => server.name === name);
    const identity = entry && oauthIdentity(entry);
    if (!identity || !entry || (trustedPixso && !isTrustedLocalPixso(entry))) throw new McpOAuthError('config');
    if (action === 'list') {
      const tools = await listOAuthMcpTools(entry, credentialDir, deadline.signal);
      console.log(JSON.stringify(tools));
    } else if (action === 'logout') {
      await new McpOAuthStore(credentialDir, identity).logout(deadline);
      console.log('Local MCP authorization cleared. Revoke access at the provider if needed.');
    } else {
      if (!resolveCredentialDir && !trustedPixso && process.platform === 'darwin') {
        const { requireNativeMcpHub } = await import('../dist/src/frameworks/execution/native-mcp-connector.js');
        await requireNativeMcpHub(nativeMcpDeployment(process.env).socket).catch(() => { throw new McpOAuthError('isolation'); });
      }
      if (!process.stdout.isTTY) throw new McpOAuthError('login');
      await loginMcp(entry, credentialDir, {
        showUrl: url => console.log(`Open this URL in your browser:\n${url}\nWait for the loopback callback, or paste its redirect URL below (input hidden).`),
        readRedirect: process.stdin.isTTY ? readRedirect : undefined,
      }, deadline);
      console.log('MCP authorization saved. Use a new session or restart the service.');
    }
  } catch (error) {
    console.error(error instanceof McpOAuthError ? error.message : 'MCP command failed.');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(error => {
  console.error(error.message === 'build' ? 'Build Otter Buddy before running MCP commands.' : 'MCP command failed.');
  process.exitCode = 1;
});
