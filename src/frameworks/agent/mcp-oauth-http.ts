import { StreamableHttpTransport, type AuthProvider, type McpFetch } from '@earendil-works/pi-mcp';
import { parseWwwAuthenticate, refreshAuthorization, type OAuthTokens } from '@earendil-works/pi-mcp/oauth';
import type { McpServerEntry } from '@earendil-works/pi-coding-agent';
import { checkMcpDeadline, McpOAuthError, McpOAuthStore, type McpDeadline, type McpOAuthGrant, type McpOAuthIdentity } from './mcp-oauth-store';

/** Source is assigned when loading the file, never from fields inside it. */
export function oauthIdentity(entry: McpServerEntry): McpOAuthIdentity | undefined {
  const config = entry.config;
  if (entry.scope !== 'global' || !config || config.enabled === false || !('url' in config) || config.oauth !== undefined) return;
  const url = httpsUrl(config.url);
  if (!url || Object.keys(config.headers ?? {}).some(key => /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$/i.test(key.trim()))) return;
  return { name: entry.name, url: url.href };
}

/** Deliberately not a general switch for other servers or workspace-provided config. */
export function isTrustedLocalPixso(entry: McpServerEntry): boolean {
  const identity = oauthIdentity(entry);
  return identity?.name === 'pixso-oauth-mcp' && identity.url === 'https://pixso.cn/mcp';
}

function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === 'https:' && !url.username && !url.password && !url.href.includes('#')) return url;
}

export function oauthEndpoint(value: string | URL, resource: string, exact?: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.href.includes('#') ||
      url.origin !== new URL(resource).origin || (exact !== undefined && url.href !== exact)) throw new McpOAuthError('remote');
  return url;
}

export function boundedFetch(resource: string, exact?: string, extraSignal?: () => AbortSignal | undefined): McpFetch {
  return async (input, init) => {
    const url = oauthEndpoint(input, resource, exact);
    const signals = [init?.signal, extraSignal?.()].filter((signal): signal is AbortSignal => !!signal);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    signal?.throwIfAborted();
    // Do not let the SDK, or fetch itself, forward a bearer/code/refresh token on a redirect.
    return await fetch(url, { ...init, signal, redirect: 'error' });
  };
}

export function requireBearer(tokens: OAuthTokens): OAuthTokens {
  if (!/^Bearer$/i.test(tokens.token_type) || !/^[A-Za-z0-9._~+/-]+=*$/.test(tokens.access_token)) throw new McpOAuthError('auth');
  // An id_token is not used to authenticate MCP requests and need not be retained.
  const { access_token, token_type, refresh_token, scope, expires_in } = tokens;
  return { access_token, token_type, refresh_token, scope, expires_in };
}

async function renewGrant(grant: McpOAuthGrant, resource: string, deadline: McpDeadline): Promise<OAuthTokens> {
  const tokenUrl = oauthEndpoint(grant.tokenUrl, resource).href;
  const issuer = oauthEndpoint(grant.issuer, resource).href;
  if (!grant.tokens.refresh_token || grant.resource !== resource) throw new McpOAuthError('auth');
  try {
    return requireBearer(await refreshAuthorization(issuer, {
      // The SDK only uses the token endpoint and client authentication metadata in this primitive.
      metadata: { issuer, token_endpoint: tokenUrl, authorization_endpoint: issuer, response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: grant.tokenAuthMethods },
      clientInformation: grant.client, resource: grant.resource, refreshToken: grant.tokens.refresh_token,
      fetch: boundedFetch(resource, tokenUrl), signal: deadline.signal,
    }));
  } catch { throw new McpOAuthError('auth'); }
}

function isRefreshable(response: Response): boolean {
  if (response.status !== 401) return false;
  const challenge = response.headers.get('www-authenticate');
  if (challenge && !/^\s*Bearer(?:\s|$)/i.test(challenge)) return false;
  const { error } = parseWwwAuthenticate(challenge);
  return !error || error === 'invalid_token';
}

export class McpOAuthConnection {
  private initialized = false;
  private readonly lifetime = new AbortController();
  private readonly store?: McpOAuthStore;
  private readonly epoch?: string;
  readonly transport: StreamableHttpTransport;

  constructor(identity: McpOAuthIdentity, credentialDir: string | undefined, headers: Record<string, string> | undefined, private readonly startup: McpDeadline) {
    checkMcpDeadline(startup);
    const store = credentialDir ? new McpOAuthStore(credentialDir, identity) : undefined;
    this.store = store;
    const snapshot = store?.snapshot();
    this.epoch = snapshot?.grant ? snapshot.epoch : undefined;
    const request = boundedFetch(identity.url, identity.url, () => this.lifetime.signal);
    const authProvider: AuthProvider = {
      token: async () => this.currentGrant()?.tokens.access_token,
      onUnauthorized: async ({ response, token }) => {
        if (!store || !this.epoch || !token || !isRefreshable(response)) throw new McpOAuthError('auth');
        const at = Math.min(performance.now() + 2000, this.initialized ? Infinity : startup.at);
        const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(Math.max(0, Math.floor(at - performance.now())))]);
        const budget = { at, signal };
        await store.refresh(this.epoch, token, budget, grant => renewGrant(grant, identity.url, budget));
      },
    };
    this.transport = new StreamableHttpTransport({ url: identity.url, headers, authProvider, fetch: async (url, init) => {
      oauthEndpoint(url, identity.url, identity.url);
      // SDK close uses a cached bearer and bypasses token(). Keep cleanup local even after logout.
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      this.currentGrant();
      return request(url, init);
    } });
    startup.signal.addEventListener('abort', this.abortStartup, { once: true });
    if (startup.signal.aborted) this.abortStartup();
  }

  private readonly abortStartup = (): void => this.lifetime.abort();

  private currentGrant(): McpOAuthGrant | undefined {
    if (!this.initialized) checkMcpDeadline(this.startup);
    this.lifetime.signal.throwIfAborted();
    // Anonymous is also an identity snapshot: a later login must not attach a bearer here.
    if (!this.epoch || !this.store) return;
    const current = this.store.snapshot();
    if (current.epoch !== this.epoch || !current.grant) throw new McpOAuthError('stale');
    return current.grant;
  }

  ready(): void {
    checkMcpDeadline(this.startup);
    this.initialized = true;
    this.startup.signal.removeEventListener('abort', this.abortStartup);
  }

  cancel(): void {
    this.startup.signal.removeEventListener('abort', this.abortStartup);
    this.lifetime.abort();
  }
}
