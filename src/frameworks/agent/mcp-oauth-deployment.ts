import { readFileSync } from 'node:fs';

const PRIVATE_MOUNT = '/mcp-private';

/** Operator opt-in is valid only in the external-executor, Hub-only volume profile. */
export function isolatedMcpOAuthDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.OTTER_MCP_OAUTH_ISOLATED === undefined) return;
  if (env.OTTER_MCP_OAUTH_ISOLATED !== '1' || env.OTTER_HUB_CONNECTOR_MODE !== 'external' || process.platform !== 'linux') {
    throw new Error('MCP OAuth requires the isolated Hub and external executor deployment.');
  }
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8');
  if (!mounts.split('\n').some(line => line.split(' ')[4] === PRIVATE_MOUNT)) {
    throw new Error('MCP OAuth requires the Hub-only /mcp-private volume.');
  }
  return PRIVATE_MOUNT;
}
