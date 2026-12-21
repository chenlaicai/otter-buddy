import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DurableMcpBridge, readSessionMcpConfig } from '../../../src/frameworks/agent/durable-mcp';
import { trustedMacPixsoEnabled } from '../../../src/frameworks/agent/mcp-oauth-deployment';
import { isTrustedLocalPixso } from '../../../src/frameworks/agent/mcp-oauth-http';
import { McpOAuthStore } from '../../../src/frameworks/agent/mcp-oauth-store';
import type { Logger } from '../../../src/usecases/ports/logger';

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const name = 'pixso-oauth-mcp';
const url = 'https://pixso.cn/mcp';
const env = { OTTER_PIXSO_TRUSTED_LOCAL: '1' };

it('requires an explicit opt-in on a managed Mac without isolated mode', () => {
  expect(trustedMacPixsoEnabled({}, 'darwin')).toBe(false);
  expect(trustedMacPixsoEnabled(env, 'darwin')).toBe(true);
  expect(trustedMacPixsoEnabled({ ...env, OTTER_HUB_CONNECTOR_MODE: 'managed' }, 'darwin')).toBe(true);
  expect(() => trustedMacPixsoEnabled(env, 'linux')).toThrow();
  expect(() => trustedMacPixsoEnabled({ ...env, OTTER_MCP_OAUTH_ISOLATED: '1' }, 'darwin')).toThrow();
  expect(() => trustedMacPixsoEnabled({ ...env, OTTER_HUB_CONNECTOR_MODE: 'external' }, 'darwin')).toThrow();
});

it('reuses the same local Pixso grant in multiple bridges and does not route it to other MCP entries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-pixso-'));
  const locations = ['workspace-a', 'workspace-b'].map(w => path.join(dir, w));
  const global = path.join(dir, 'mcp.json');
  const bridges: DurableMcpBridge[] = [];
  const calls: Array<[string, string | null, string | undefined]> = [];
  vi.stubGlobal('fetch', async (resource: URL, init: RequestInit) => {
    const rpc = init.body ? JSON.parse(String(init.body)) : {};
    calls.push([resource.href, new Headers(init.headers).get('authorization'), rpc.method]);
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result = rpc.method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1' } } : { tools: [{ name: 'mock_list', inputSchema: { type: 'object' } }] };
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
  });
  try {
    await fs.writeFile(global, JSON.stringify({ mcpServers: { [name]: { url }, another: { url: 'https://other.invalid/mcp' } } }));
    await Promise.all(locations.map(w => fs.mkdir(w)));
    await fs.writeFile(path.join(locations[0], 'mcp.json'), JSON.stringify({ mcpServers: { workspace: { url } } }));
    const store = new McpOAuthStore(dir, { name, url });
    await store.install(undefined, { resource: url, issuer: 'https://pixso.cn', tokenUrl: 'https://pixso.cn/token',
      client: { client_id: 'fixture-only' }, tokens: { token_type: 'Bearer', access_token: 'fixture-only' } },
    { at: performance.now() + 2000, signal: AbortSignal.timeout(2000) });
    for (const workspace of locations) {
      const entries = await readSessionMcpConfig(workspace, global);
      expect(entries.filter(isTrustedLocalPixso).map(entry => entry.name)).toEqual([name]);
      const bridge = new DurableMcpBridge(entries, workspace, logger, { trustedPixsoSessionDir: dir });
      bridges.push(bridge);
      expect((await bridge.registrations()).some(tool => tool.name.includes(name))).toBe(true);
    }
    expect(calls.filter(([, bearer, method]) => bearer === 'Bearer fixture-only' && method === 'tools/list')).toHaveLength(2);
    expect(calls.filter(([resource]) => resource === 'https://other.invalid/mcp').every(([, bearer]) => !bearer)).toBe(true);
    expect(calls.some(([resource, bearer]) => resource === url && !bearer)).toBe(true); // workspace endpoint remains anonymous
    const restricted = await readSessionMcpConfig(locations[1], global, 'restricted');
    expect(restricted).toEqual([]);
  } finally {
    await Promise.all(bridges.map(bridge => bridge.close()));
    vi.unstubAllGlobals();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
