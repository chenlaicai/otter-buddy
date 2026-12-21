import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';

export const secretMarker = 'fixture-sensitive-response';
export const afterConsent = 'local-code';
export const firstAccess = 'local-access-old';
export const secondAccess = 'local-access-new';
export const redirectTarget = '/must-not-hit';
export interface RecordedRequest { url: string; auth?: string; method?: string; rpc?: string; body: string }
type Override = (req: RecordedRequest, response: ServerResponse) => boolean;

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const part of request) chunks.push(Buffer.from(part));
  return Buffer.concat(chunks).toString();
}

export async function startMcpOAuthFixture(dir: string) {
  const key = path.join(dir, 'fixture-key.pem');
  const cert = path.join(dir, 'fixture-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const requests: RecordedRequest[] = [];
  const control: { override?: Override; rotated?: boolean } = {};
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
  const origin = `https://127.0.0.1:${address.port}`;
  const resource = `${origin}/mcp`;
  server.on('request', (request, response) => {
    void respond(request, response).catch(() => response.destroy());
  });
  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await bodyOf(request);
    const url = request.url ?? '';
    const rpc = body && (url === '/mcp' || url.startsWith('/public') || url.startsWith('/slow') || url === '/other') ? JSON.parse(body) : undefined;
    const entry = { url, auth: request.headers.authorization, method: request.method, rpc: rpc?.method, body };
    requests.push(entry);
    if (control.override?.(entry, response)) return;
    const send = (value: unknown, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (url === '/metadata') {
      send({ resource, authorization_servers: [origin], scopes_supported: ['mcp:connect'] });
    } else if (url === '/.well-known/oauth-authorization-server') {
      send({ issuer: origin, authorization_endpoint: `${origin}/authorize`, registration_endpoint: `${origin}/register`,
        token_endpoint: `${origin}/token`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true });
    } else if (url === '/register') {
      send({ client_id: 'local-client', redirect_uris: JSON.parse(body).redirect_uris }, 201);
    } else if (url === '/token') {
      tokenResponse(body, send);
    } else if (url === '/mcp' && entry.auth !== `Bearer ${control.rotated ? secondAccess : firstAccess}`) {
      const error = entry.auth ? 'error="invalid_token", ' : '';
      response.writeHead(401, { 'www-authenticate': `Bearer ${error}resource_metadata="${origin}/metadata"` }).end(secretMarker);
    } else if (rpc?.id !== undefined) {
      const result = rpcResult(rpc.method);
      send({ jsonrpc: '2.0', id: rpc.id, result });
    } else { response.writeHead(202).end(); }
  }
  return { origin, resource, cert, control, requests, close: async () => {
    const finished = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await finished;
  } };
}

function tokenResponse(body: string, send: (value: unknown, status?: number) => void): void {
  const params = new URLSearchParams(body);
  if (params.get('grant_type') === 'refresh_token' && params.get('refresh_token') === 'local-refresh-old') {
    send({ token_type: 'Bearer', access_token: secondAccess, refresh_token: 'local-refresh-new' });
  } else if (params.get('code') === afterConsent && params.get('code_verifier')) {
    send({ token_type: 'Bearer', access_token: firstAccess, refresh_token: 'local-refresh-old' });
  } else send({ error: 'invalid_grant', error_description: secretMarker }, 400);
}

function rpcResult(method: string): unknown {
  switch (method) {
    case 'initialize': return { protocolVersion: '2025-11-25', serverInfo: { name: 'local-mcp', version: '1' },
      capabilities: { tools: {}, resources: {} }, instructions: 'local mock MCP instructions' };
    case 'tools/list': return { tools: [{ name: 'show_local', inputSchema: { type: 'object' } }] };
    case 'tools/call': return { content: [{ type: 'text', text: 'local tool output' }] };
    case 'resources/read': return { contents: [{ uri: 'local://resource', text: 'local resource output' }] };
    default: return {};
  }
}
