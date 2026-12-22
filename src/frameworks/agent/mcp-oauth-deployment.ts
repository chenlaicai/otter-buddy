import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Opt-in only for the owner's native Mac where the Hub and managed executor already share trust. */
export function trustedMacPixsoEnabled(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  if (env.OTTER_PIXSO_TRUSTED_LOCAL === undefined) return false;
  if (env.OTTER_PIXSO_TRUSTED_LOCAL !== '1' || platform !== 'darwin' ||
      env.OTTER_MCP_OAUTH_ISOLATED !== undefined ||
      (env.OTTER_HUB_CONNECTOR_MODE !== undefined && env.OTTER_HUB_CONNECTOR_MODE !== 'managed')) {
    throw new Error('Trusted local Pixso requires macOS managed mode and cannot be combined with isolated OAuth.');
  }
  return true;
}

const PRIVATE_MOUNT = '/mcp-private';

const nativeError = 'MCP OAuth on macOS needs a dedicated non-admin executor account and an absolute Hub-owned private directory.';

export function validateNativeOAuthDir(dir: string, uid: number): string {
  if (!path.isAbsolute(dir) || uid === 0) throw new Error(nativeError);
  // Use the canonical location; Darwin's /var and /tmp aliases should not become credential paths.
  const canonical = realpathSync(dir);
  if (canonical !== dir) throw new Error(nativeError);
  for (let current = dir;; current = path.dirname(current)) {
    checkNativeDirectory(current, uid, current === dir);
    if (current === path.dirname(current)) return canonical;
  }
}

function checkNativeDirectory(dir: string, uid: number, vault: boolean): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (vault ? stat.uid !== uid || (stat.mode & 0o7777) !== 0o700
    : (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022) !== 0)) throw new Error(nativeError);
  // POSIX mode is not the effective access policy when a Darwin ACL is present. Reject it
  // on the vault itself. Ancestors may have default ACLs (e.g. deny delete on /Users).
  const listing = execFileSync('/bin/ls', ['-blde', dir], { encoding: 'utf8', timeout: 1000 });
  const acl = listing.split('\n').slice(1).filter(line => /^\s*\d+:/.test(line));
  if (vault ? acl.length : acl.some(line => /\ballow\b/.test(line))) throw new Error(nativeError);
}

export function nativeMcpDeployment(env: NodeJS.ProcessEnv): { dir: string; executorUid: number; socket: string } {
  const { OTTER_MCP_OAUTH_DIR: dir, OTTER_MCP_EXECUTOR_USER: executor } = env;
  const uid = process.getuid?.();
  if (!dir || !executor || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(executor) || !uid) throw new Error(nativeError);
  try {
    const executorUid = Number(execFileSync('/usr/bin/id', ['-u', executor], { encoding: 'utf8', timeout: 1000 }).trim());
    const groups = execFileSync('/usr/bin/id', ['-Gn', executor], { encoding: 'utf8', timeout: 1000 }).trim().split(/\s+/);
    if (!Number.isSafeInteger(executorUid) || executorUid <= 0 || executorUid === uid ||
        groups.some(group => ['admin', 'wheel', 'sudo'].includes(group))) throw new Error(nativeError);
    return { dir: validateNativeOAuthDir(dir, uid), executorUid, socket: validateSocket(env.OTTER_MCP_EXECUTOR_SOCKET, uid) };
  } catch { throw new Error(nativeError); }
}

function validateSocket(socket: string | undefined, uid: number): string {
  if (!socket || !/^\/[a-zA-Z0-9_./-]+$/.test(socket) || socket.length > 99 ||
      realpathSync(path.dirname(socket)) !== path.dirname(socket)) throw new Error(nativeError);
  for (let current = path.dirname(socket);; current = path.dirname(current)) {
    checkNativeDirectory(current, uid, false);
    if (current === path.dirname(current)) return socket;
  }
}

/** Operator opt-in is valid only with an external executor and an OS-isolated credential store. */
export function isolatedMcpOAuthDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.OTTER_MCP_OAUTH_ISOLATED === undefined) return;
  if (env.OTTER_MCP_OAUTH_ISOLATED !== '1' || env.OTTER_HUB_CONNECTOR_MODE !== 'external') {
    throw new Error('MCP OAuth requires the isolated Hub and external executor deployment.');
  }
  if (process.platform === 'darwin') return nativeMcpDeployment(env).dir;
  if (process.platform !== 'linux') throw new Error('MCP OAuth requires the isolated Hub and external executor deployment.');
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8');
  if (!mounts.split('\n').some(line => line.split(' ')[4] === PRIVATE_MOUNT)) {
    throw new Error('MCP OAuth requires the Hub-only /mcp-private volume.');
  }
  return PRIVATE_MOUNT;
}
