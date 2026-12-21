import { randomUUID } from 'node:crypto';
import type { McpServerEntry } from '@earendil-works/pi-coding-agent';
import {
  discoverOAuthServerInfo, exchangeAuthorizationCode, OAuthCallbackServer, parseWwwAuthenticate,
  registerClient, responseFromRedirectUrl, startAuthorization,
} from '@earendil-works/pi-mcp/oauth';
import { boundedFetch, oauthEndpoint, oauthIdentity, requireBearer } from './mcp-oauth-http';
import { checkMcpDeadline, McpOAuthError, McpOAuthStore, type McpDeadline } from './mcp-oauth-store';

const CALLBACK_PATH = '/mcp-oauth/callback';
interface LoginInteraction {
  showUrl: (url: string) => void;
  readRedirect?: (signal: AbortSignal) => Promise<string>;
}

async function challengeFor(resource: string, headers: Record<string, string> | undefined, signal: AbortSignal) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('content-type', 'application/json');
  requestHeaders.set('accept', 'application/json, text/event-stream');
  const response = await boundedFetch(resource, resource)(resource, {
    method: 'POST', headers: requestHeaders, signal,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'otter-buddy', version: '1.5.0' },
    } }),
  });
  void response.body?.cancel().catch(() => undefined);
  const value = response.headers.get('www-authenticate');
  if (response.status !== 401 || !value || !/^\s*Bearer\s+/i.test(value)) throw new McpOAuthError('auth');
  const challenge = parseWwwAuthenticate(value);
  if (!challenge.resourceMetadataUrl || (challenge.error && challenge.error !== 'invalid_token')) throw new McpOAuthError('auth');
  return challenge;
}

async function awaitResponse(callback: OAuthCallbackServer, state: string, url: string, interaction: LoginInteraction, signal: AbortSignal) {
  const pending = callback.waitForCallback(state, CALLBACK_PATH);
  const stop = new AbortController();
  const waitSignal = AbortSignal.any([signal, stop.signal]);
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new McpOAuthError('timeout'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  const pasted = interaction.readRedirect && Promise.resolve().then(async () => responseFromRedirectUrl(
    await interaction.readRedirect!(waitSignal), { state, redirectUrl: callback.redirectUrl },
  ));
  const result = Promise.race(pasted ? [pending, pasted, cancelled] : [pending, cancelled]);
  try {
    if (!signal.aborted) interaction.showUrl(url);
    return await result;
  } finally {
    void result.catch(() => undefined);
    stop.abort();
    signal.removeEventListener('abort', abort);
  }
}

async function discoverLogin(resource: string, headers: Record<string, string> | undefined, signal: AbortSignal) {
  const challenge = await challengeFor(resource, headers, signal);
  const info = await discoverOAuthServerInfo(resource, {
    resourceMetadataUrl: oauthEndpoint(challenge.resourceMetadataUrl!, resource), fetch: boundedFetch(resource), signal,
  });
  const metadata = info.authorizationServerMetadata;
  if (!metadata || !metadata.registration_endpoint || info.resourceMetadata?.resource !== resource ||
      !metadata.code_challenge_methods_supported?.includes('S256')) throw new McpOAuthError('login');
  const issuer = oauthEndpoint(metadata.issuer, resource);
  oauthEndpoint(info.authorizationServerUrl, resource, issuer.href);
  oauthEndpoint(metadata.authorization_endpoint, resource);
  return { metadata, issuer, tokenUrl: oauthEndpoint(metadata.token_endpoint, resource).href,
    registerUrl: oauthEndpoint(metadata.registration_endpoint, resource).href,
    scope: challenge.scope ?? info.resourceMetadata.scopes_supported?.join(' ') };
}

async function obtainGrant(resource: string, headers: Record<string, string> | undefined, interaction: LoginInteraction, deadline: McpDeadline) {
  const { signal } = deadline;
  const { metadata, issuer, tokenUrl, registerUrl, scope } = await discoverLogin(resource, headers, signal);
  checkMcpDeadline(deadline);
  const callback = await OAuthCallbackServer.listen({ host: '127.0.0.1', path: CALLBACK_PATH,
    timeoutMs: Math.max(1, Math.ceil(deadline.at - performance.now())),
    renderPage: page => page.ok ? 'Response received. Check your terminal.' : 'Authorization response rejected. Check your terminal.',
  });
  try {
    const redirectUrl = callback.redirectUrl;
    const registered = await registerClient(issuer, {
      metadata, scope, fetch: boundedFetch(resource, registerUrl), signal,
      clientMetadata: { redirect_uris: [redirectUrl], client_name: 'Otter Buddy', application_type: 'native',
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
    });
    if (!registered.redirect_uris.includes(redirectUrl)) throw new McpOAuthError('login');
    const client = { client_id: registered.client_id, client_secret: registered.client_secret };
    const state = randomUUID();
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, clientInformation: client, redirectUrl, scope, resource, state });
    checkMcpDeadline(deadline);
    const response = await awaitResponse(callback, state, oauthEndpoint(authorizationUrl, resource).href, interaction, signal);
    if (response.iss !== undefined ? response.iss !== metadata.issuer : metadata.authorization_response_iss_parameter_supported) {
      throw new McpOAuthError('login');
    }
    checkMcpDeadline(deadline);
    const tokens = requireBearer(await exchangeAuthorizationCode(issuer, {
      metadata, clientInformation: client, resource, redirectUrl, code: response.code, codeVerifier,
      fetch: boundedFetch(resource, tokenUrl), signal,
    }));
    return { resource, issuer: issuer.href, tokenUrl, tokenAuthMethods: metadata.token_endpoint_auth_methods_supported, client, tokens };
  } finally { await callback.close().catch(() => undefined); }
}

export async function loginMcp(entry: McpServerEntry, sessionDir: string, interaction: LoginInteraction, deadline: McpDeadline): Promise<void> {
  const identity = oauthIdentity(entry);
  if (!identity || !('url' in entry.config)) throw new McpOAuthError('config');
  const store = new McpOAuthStore(sessionDir, identity);
  const { epoch } = store.snapshot();
  checkMcpDeadline(deadline);
  const grant = await obtainGrant(identity.url, entry.config.headers, interaction, deadline).catch(error => {
    if (error instanceof McpOAuthError && ['auth', 'timeout'].includes(error.code)) throw error;
    throw new McpOAuthError('login');
  });
  await store.install(epoch, grant, deadline);
}
