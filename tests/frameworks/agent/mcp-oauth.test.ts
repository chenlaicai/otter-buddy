import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DurableMcpBridge, readAdminMcpConfig, readSessionMcpConfig } from '../../../src/frameworks/agent/durable-mcp';
import { isolatedMcpOAuthDir } from '../../../src/frameworks/agent/mcp-oauth-deployment';
import { boundedFetch, oauthIdentity } from '../../../src/frameworks/agent/mcp-oauth-http';
import { loginMcp } from '../../../src/frameworks/agent/mcp-oauth-login';
import { McpOAuthStore } from '../../../src/frameworks/agent/mcp-oauth-store';
import type { Logger } from '../../../src/usecases/ports/logger';
import { afterConsent, firstAccess, redirectTarget, secretMarker, secondAccess, startMcpOAuthFixture } from '../../helpers/mcp-oauth-fixture';

const name = 'pixso-oauth-mcp';
const exec = promisify(execFile);
const logger: Logger = { debug() {}, info() {}, warn: vi.fn(), error() {}, child() { return this; } };
let dir: string;
let workspace: string;
let upstream: Awaited<ReturnType<typeof startMcpOAuthFixture>>;
let bridge: DurableMcpBridge | undefined;
const originalCAs = tls.getCACertificates();
const budget = (ms = 4000) => ({ at: performance.now() + ms, signal: AbortSignal.timeout(ms) });
const entries = () => readAdminMcpConfig(dir);
const entry = async () => (await entries())[0];
const store = (url = upstream.resource, serverName = name) => new McpOAuthStore(dir, { name: serverName, url });
const writeConfig = (servers: unknown, location = dir) => fs.writeFile(path.join(location, 'mcp.json'), JSON.stringify({ mcpServers: servers }));

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-mcp-oauth-'));
  workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  upstream = await startMcpOAuthFixture(dir);
  tls.setDefaultCACertificates([...originalCAs, await fs.readFile(upstream.cert, 'utf8')]);
  await writeConfig({ [name]: { url: upstream.resource, exposure: 'direct' } });
  vi.mocked(logger.warn).mockClear();
});

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  await upstream.close();
  tls.setDefaultCACertificates(originalCAs);
  await fs.rm(dir, { recursive: true, force: true });
});

function consent(authorize: string): URL {
  const url = new URL(authorize);
  const result = new URL(url.searchParams.get('redirect_uri')!);
  result.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: afterConsent, iss: upstream.origin }).toString();
  return result;
}

async function signIn(tweak?: (callback: URL) => void): Promise<void> {
  let url = '';
  await loginMcp(await entry(), dir, { showUrl: value => { url = value; }, readRedirect: async () => {
    const callback = consent(url);
    tweak?.(callback);
    return callback.href;
  } }, budget());
}

function makeBridge(config: Awaited<ReturnType<typeof entries>>, readOnly = false): DurableMcpBridge {
  bridge = new DurableMcpBridge(config, workspace, logger, { oauthSessionDir: dir, readOnly });
  return bridge;
}

async function call(tool: Awaited<ReturnType<DurableMcpBridge['registrations']>>[number], args = {}) {
  return tool.execute(args, {} as never, { abortSignal: new AbortController().signal } as never);
}

function command(action: string) {
  return exec(process.execPath, ['tests/fixtures/mcp-oauth-cli.mjs', action, name, '--session-dir', dir], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: upstream.cert }, timeout: 5000,
  });
}

describe('deployment MCP OAuth against local HTTPS', () => {
  it('exchanges PKCE through a real loopback callback, persists privately and lists from a fresh process', async () => {
    const args = [process.execPath, 'tests/fixtures/mcp-oauth-cli.mjs', 'login', name, '--session-dir', dir];
    const cli = spawn('python3', ['tests/fixtures/mcp-oauth-tty.py', ...args], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: upstream.cert },
    });
    const exited = once(cli, 'close');
    let terminal = '';
    cli.stdout.setEncoding('utf8').on('data', chunk => { terminal += chunk; });
    let authorization = '';
    try {
      await vi.waitFor(() => {
        authorization = terminal.match(/https:\/\/[^\s]+\/authorize\?[^\s]+/)?.[0] ?? '';
        expect(authorization).not.toBe('');
      }, { timeout: 2500 });
      const received = await fetch(consent(authorization));
      expect(await received.text()).toBe('Response received. Check your terminal.');
      expect(await exited).toMatchObject([0, null]);
      expect(terminal).toContain('MCP authorization saved.');
      expect(terminal).not.toContain(firstAccess);
    } finally { cli.kill(); }
    const challenge = new URL(authorization).searchParams.get('code_challenge');
    const code = new URLSearchParams(upstream.requests.find(request => request.url === '/token')?.body);
    expect(createHash('sha256').update(code.get('code_verifier')!).digest('base64url')).toBe(challenge);
    const file = path.join(dir, 'mcp-oauth', 'credentials.sqlite');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(JSON.parse((await command('list')).stdout)).toEqual(['show_local']);
    expect(upstream.requests.map(r => r.rpc)).not.toContain('tools/call');
  });

  it.each(['state', 'path', 'iss', 'missing-iss'])('rejects wrong %s before exchanging and leaves previous grant alone', async field => {
    await signIn();
    const epoch = store().snapshot().epoch;
    await expect(signIn(callback => {
      if (field === 'path') callback.pathname = '/not-the-callback';
      else if (field === 'missing-iss') callback.searchParams.delete('iss');
      else callback.searchParams.set(field, secretMarker);
    })).rejects.toThrow('existing authorization was not replaced');
    expect(store().snapshot().epoch).toBe(epoch);
    expect(upstream.requests.filter(r => r.url === '/token')).toHaveLength(1);
  });

  it('does not reflect error_description in the callback page or propagated error', async () => {
    let received!: Promise<string>;
    const pending = loginMcp(await entry(), dir, { showUrl: url => {
      const callback = consent(url);
      callback.searchParams.set('error', 'access_denied');
      callback.searchParams.set('error_description', secretMarker);
      received = fetch(callback).then(response => response.text());
    } }, budget());
    await expect(pending).rejects.toThrow('existing authorization was not replaced');
    expect(await received).toBe('Authorization response rejected. Check your terminal.');
    expect(store().snapshot().grant).toBeUndefined();
  });

  it('closes the callback and does not create credentials when login is cancelled', async () => {
    const cancel = new AbortController();
    let callback: URL | undefined;
    await expect(loginMcp(await entry(), dir, { showUrl: url => {
      callback = consent(url);
      cancel.abort();
    } }, { ...budget(), signal: cancel.signal })).rejects.toThrow('cancelled or timed out');
    await expect(fetch(callback!)).rejects.toThrow('fetch failed');
    await expect(fs.access(path.join(dir, 'mcp-oauth'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an unexpected same-origin credential destination before calling fetch', async () => {
    const start = upstream.requests.length;
    const request = boundedFetch(upstream.resource, `${upstream.origin}/token`);
    await expect(request(`${upstream.origin}${redirectTarget}`, { method: 'POST', body: 'private-exchange' })).rejects.toThrow('Remote MCP');
    expect(upstream.requests).toHaveLength(start);
  });

  it.each(['/metadata', '/.well-known/oauth-authorization-server', '/register', '/token'])('does not follow a login redirect from %s', async endpoint => {
    upstream.control.override = (request, response) => {
      if (request.url !== endpoint) return false;
      response.writeHead(307, { location: redirectTarget }).end(secretMarker);
      return true;
    };
    await expect(signIn()).rejects.toThrow('existing authorization was not replaced');
    expect(upstream.requests.map(r => r.url)).not.toContain(redirectTarget);
    await expect(fs.access(path.join(dir, 'mcp-oauth'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a different-origin registration endpoint and a wrong resource before DCR', async () => {
    for (const target of ['resource', 'issuer', 'endpoint']) {
      const before = upstream.requests.length;
      upstream.control.override = (request, response) => {
        if (request.url === '/metadata' && target !== 'endpoint') {
          response.end(JSON.stringify({ resource: target === 'resource' ? `${upstream.origin}/other` : upstream.resource,
            authorization_servers: [target === 'issuer' ? 'https://127.0.0.1:1' : upstream.origin] }));
          return true;
        }
        if (request.url !== '/.well-known/oauth-authorization-server' || target !== 'endpoint') return false;
        response.end(JSON.stringify({ issuer: upstream.origin, authorization_endpoint: `${upstream.origin}/authorize`,
          registration_endpoint: 'https://127.0.0.1:1/register', token_endpoint: `${upstream.origin}/token`,
          response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] }));
        return true;
      };
      await expect(signIn()).rejects.toThrow('existing authorization was not replaced');
      expect(upstream.requests.slice(before).map(r => r.url)).not.toContain('/register');
    }
  });

  it('shares a rotating refresh across simultaneous 401s, with one SDK retry each', async () => {
    await signIn();
    const tools = await makeBridge(await entries()).registrations();
    upstream.control.rotated = true;
    await expect(Promise.all([call(tools[0]), call(tools[0])])).resolves.toHaveLength(2);
    expect(upstream.requests.filter(r => r.url === '/token')).toHaveLength(2);
    expect(upstream.requests.filter(r => r.rpc === 'tools/call').map(r => r.auth)).toEqual([
      `Bearer ${firstAccess}`, `Bearer ${firstAccess}`, `Bearer ${secondAccess}`, `Bearer ${secondAccess}`,
    ]);
    expect(store().snapshot().grant?.tokens.refresh_token).toBe('local-refresh-new');
  });

  it.each(['resume', 'expired', 'terminate'])('keeps a stopped refresh writer exclusive until %s', async disposition => {
    await signIn();
    upstream.control.rotated = true;
    let refreshResponse: import('node:http').ServerResponse | undefined;
    upstream.control.override = (request, response) => {
      if (request.url !== '/token') return false;
      refreshResponse = response; // A separate CLI process is now holding BEGIN IMMEDIATE.
      return true;
    };
    const refresh = spawn(process.execPath, ['tests/fixtures/mcp-oauth-cli.mjs', 'list', name, '--session-dir', dir], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: upstream.cert }, stdio: 'ignore',
    });
    const exited = once(refresh, 'exit');
    try {
      await vi.waitFor(() => expect(refreshResponse).toBeDefined(), { timeout: 1500 });
      expect(refresh.kill('SIGSTOP')).toBe(true);
      const initial = store().snapshot();
      await expect(store().logout(budget(120))).rejects.toThrow('cancelled or timed out');
      await expect(store().install(initial.epoch, initial.grant!, budget(120))).rejects.toThrow('cancelled or timed out');
      expect(store().snapshot()).toEqual(initial);
      if (disposition !== 'terminate') {
        if (disposition === 'expired') await new Promise(resolve => setTimeout(resolve, 2100));
        refreshResponse!.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          token_type: 'Bearer', access_token: secondAccess, refresh_token: 'local-refresh-new',
        }));
        expect(refresh.kill('SIGCONT')).toBe(true);
        expect(await exited).toEqual([disposition === 'resume' ? 0 : 1, null]);
        expect(store().snapshot().grant?.tokens.access_token).toBe(disposition === 'resume' ? secondAccess : firstAccess);
      } else {
        expect(refresh.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual([null, 'SIGKILL']);
        expect(store().snapshot()).toEqual(initial);
      }
      await store().logout(budget());
      expect(store().snapshot().grant).toBeUndefined();
    } finally { refresh.kill('SIGKILL'); }
  });

  it.each(['logout', 'login'])('rejects a late code exchange after a different %s has committed', async action => {
    await signIn();
    const original = store().snapshot();
    let exchange: import('node:http').ServerResponse | undefined;
    upstream.control.override = (request, response) => {
      if (request.url !== '/token' || exchange) return false;
      exchange = response;
      return true;
    };
    const pending = signIn();
    const rejection = expect(pending).rejects.toThrow('authorization changed');
    await vi.waitFor(() => expect(exchange).toBeDefined());
    expect(store().snapshot()).toEqual(original);
    if (action === 'login') await signIn();
    else await store().logout(budget());
    const committed = store().snapshot();
    exchange!.end(JSON.stringify({ token_type: 'Bearer', access_token: 'outdated-code-exchange' }));
    await rejection;
    expect(store().snapshot()).toEqual(committed);
  });

  it.each(['mcp', 'refresh', '403', '500'])('rejects %s without leaking remote error body or following redirects', async mode => {
    await signIn();
    const tools = await makeBridge(await entries()).registrations();
    upstream.control.rotated = mode === 'refresh';
    upstream.control.override = (request, response) => {
      if (request.url !== (mode === 'refresh' ? '/token' : '/mcp')) return false;
      if (mode === '403') response.writeHead(403, { 'www-authenticate': 'Bearer error="insufficient_scope"' });
      else if (mode === '500') response.writeHead(500);
      else response.writeHead(307, { location: redirectTarget });
      response.end(secretMarker);
      return true;
    };
    await expect(call(tools[0])).rejects.toThrow(/^(Remote MCP connection or request failed|MCP authorization required; an administrator must run mcp:login)\.$/);
    expect(upstream.requests.filter(r => r.url === '/token')).toHaveLength(mode === 'refresh' ? 2 : 1);
    expect(upstream.requests.map(r => r.url)).not.toContain(redirectTarget);
    expect(store().snapshot().grant?.tokens.access_token).toBe(firstAccess);
  });

  it('invalidates pooled tool and resource dispatch and leaves no bearer on close', async () => {
    await signIn();
    const b = makeBridge(await entries());
    const tools = await b.registrations();
    expect(tools.map(t => t.name)).toEqual([`mcp__${name}__show_local`, `mcp__${name}__read_resource`]);
    const count = upstream.requests.length;
    await command('logout');
    await expect(call(tools[0])).rejects.toThrow('authorization changed');
    await expect(call(tools[1], { uri: 'local://resource' })).rejects.toThrow('authorization changed');
    await b.close();
    expect(upstream.requests).toHaveLength(count);
    await expect(command('list')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('authorization required') });
    expect(upstream.requests.slice(count).every(r => r.auth === undefined)).toBe(true);
  });

  it('rejects unsafe permission and linked files without fixing them or dispatching', async () => {
    await signIn();
    const file = path.join(dir, 'mcp-oauth', 'credentials.sqlite');
    const start = upstream.requests.length;
    await fs.chmod(file, 0o644);
    await expect(command('list')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('store is unavailable') });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o644);
    await fs.chmod(file, 0o600);
    await fs.rename(file, `${file}.backup`);
    await fs.symlink(`${file}.backup`, file);
    await expect(command('logout')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('store is unavailable') });
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(upstream.requests).toHaveLength(start);
  });

});

describe('deployment MCP OAuth session routing', () => {
  it('rejects configured OAuth in managed mode even when the opt-in is set', () => {
    expect(isolatedMcpOAuthDir({})).toBeUndefined();
    expect(() => isolatedMcpOAuthDir({ OTTER_MCP_OAUTH_ISOLATED: '1', OTTER_HUB_CONNECTOR_MODE: 'managed' })).toThrow('external executor');
  });

  it('does not load shared authorization without the isolated deployment directory', async () => {
    await signIn();
    const start = upstream.requests.length;
    bridge = new DurableMcpBridge(await entries(), workspace, logger);
    expect(await bridge.registrations()).toEqual([]);
    expect(upstream.requests.slice(start)).toHaveLength(1);
    expect(upstream.requests.at(-1)?.auth).toBeUndefined();
    await expect(exec(process.execPath, ['scripts/mcp-oauth.mjs', 'login', name, '--session-dir', dir], {
      env: { ...process.env, OTTER_MCP_OAUTH_ISOLATED: undefined },
    })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('disabled outside') });
    expect(upstream.requests.slice(start)).toHaveLength(1);
  });

  it('does not attach new authorization to an already-open anonymous connection', async () => {
    await writeConfig({ [name]: { url: `${upstream.origin}/public` } });
    const tools = await makeBridge(await entries()).registrations();
    expect(tools).toHaveLength(2);
    expect(store().snapshot().grant).toBeUndefined();
    await writeConfig({ [name]: { url: upstream.resource } });
    await signIn();
    await store(`${upstream.origin}/public`).install(undefined, store().snapshot().grant!, budget());
    await call(tools[0]);
    expect(upstream.requests.filter(r => r.url === '/public').every(r => r.auth === undefined)).toBe(true);
  });

  it('does not load the deployment credential on workspace, changed URL, read-only, or explicit old routes', async () => {
    await signIn();
    await writeConfig({ forged: { url: `${upstream.origin}/public`, scope: 'global', exposure: 'direct' } }, workspace);
    await writeConfig({ [name]: { url: upstream.resource }, changed: { url: `${upstream.origin}/other` },
      opted: { url: `${upstream.origin}/public-opted`, oauth: false }, static: { url: `${upstream.origin}/public-static`, headers: { aUtHoRiZaTiOn: 'Bearer local-static' } } });
    const config = await readSessionMcpConfig(workspace, path.join(dir, 'mcp.json'));
    expect(config.map(e => e.scope)).toEqual(['global', 'global', 'global', 'global', 'project']);
    expect(config.map(e => oauthIdentity(e)?.name)).toEqual([name, 'changed', undefined, undefined, undefined]);
    const start = upstream.requests.length;
    const b = makeBridge(config, true);
    expect(await b.registrations()).toHaveLength(6);
    expect(b.instructions()).not.toContain(name);
    expect(upstream.requests.slice(start).map(r => r.url)).not.toContain('/mcp');
    expect(upstream.requests.slice(start).map(r => r.url)).not.toContain('/other');
    expect(upstream.requests.find(r => r.url === '/public-static')?.auth).toBe('Bearer local-static');
    expect(upstream.requests.filter(r => r.url === '/public' || r.url === '/public-opted').every(r => !r.auth)).toBe(true);
    await b.close();
    await writeConfig({ [name]: { url: `${upstream.origin}/other` } });
    expect(await makeBridge(await entries()).registrations()).toHaveLength(2);
    expect(upstream.requests.filter(r => r.url === '/other').every(r => !r.auth)).toBe(true);
  });

  it('external routing loads only its authorized workspace endpoint, not the stored global identity', async () => {
    await signIn();
    await writeConfig({ local: { url: 'http://127.0.0.1:12345/mcp', exposure: 'direct', timeout: 5,
      headers: { authorization: `Bearer ${'a'.repeat(43)}` } } }, workspace);
    const start = upstream.requests.length;
    const config = await readSessionMcpConfig(workspace, path.join(dir, 'mcp.json'), 'restricted');
    expect(config.map(e => [e.name, e.scope, oauthIdentity(e)])).toEqual([['local', 'project', undefined]]);
    expect(upstream.requests).toHaveLength(start);
  });

  it('bounds multiple slow candidates together and never registers a late result', async () => {
    await writeConfig({ slow1: { url: `${upstream.origin}/slow1` }, good: { url: `${upstream.origin}/public` }, slow2: { url: `${upstream.origin}/slow2` } });
    upstream.control.override = request => {
      if (request.url === '/slow1' || (request.url === '/slow2' && request.rpc === 'notifications/initialized')) {
        // Deliberately never finish: different stages of the same shared startup budget.
        return true;
      }
      return false;
    };
    const start = performance.now();
    const b = makeBridge(await entries());
    const tools = await b.registrations();
    expect(performance.now() - start).toBeLessThan(3800);
    expect(tools.map(t => t.name)).toEqual(['mcp__good__show_local', 'mcp__good__read_resource']);
    expect(b.instructions()).toBe('good: local mock MCP instructions');
    expect(vi.mocked(logger.warn).mock.calls).toEqual([['Optional remote MCP unavailable; skipped'], ['Optional remote MCP unavailable; skipped']]);
    await expect(call(tools[0])).resolves.toMatchObject({ output: [{ type: 'text', text: 'local tool output' }] });
  });
});
