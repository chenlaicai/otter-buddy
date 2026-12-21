import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isolatedMcpOAuthDir, validateNativeOAuthDir } from '../../../src/frameworks/agent/mcp-oauth-deployment';

it('does not turn on isolation unless explicitly selected', () => {
  expect(isolatedMcpOAuthDir({ OTTER_MCP_OAUTH_DIR: '/unused' })).toBeUndefined();
  expect(() => isolatedMcpOAuthDir({ OTTER_MCP_OAUTH_ISOLATED: '1', OTTER_HUB_CONNECTOR_MODE: 'managed' })).toThrow('external executor');
});

describe.skipIf(process.platform !== 'darwin' || !process.getuid?.())('macOS native Pixso credential boundary', () => {
  let root: string;
  let vault: string;
  const uid = process.getuid?.() ?? 0;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcp-native-')));
    vault = path.join(root, 'vault');
    mkdirSync(vault, { mode: 0o700 });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('accepts a private directory under an owner-controlled path', () => {
    expect(validateNativeOAuthDir(vault, uid)).toBe(vault);
  });

  it('does not accept an alias, a shared directory, or writable ancestors', () => {
    const alias = path.join(root, 'alias');
    symlinkSync(vault, alias);
    expect(() => validateNativeOAuthDir(alias, uid)).toThrow();
    chmodSync(vault, 0o750);
    expect(() => validateNativeOAuthDir(vault, uid)).toThrow();
    chmodSync(vault, 0o700);
    chmodSync(root, 0o770);
    expect(() => validateNativeOAuthDir(vault, uid)).toThrow();
  });

  it('does not mistake mode 0700 for ACL isolation', () => {
    execFileSync('/bin/chmod', ['+a', 'group:everyone allow search', vault]);
    expect(() => validateNativeOAuthDir(vault, uid)).toThrow();
  });

  it('rejects a configuration naming the Hub user as executor', () => {
    expect(() => isolatedMcpOAuthDir({ OTTER_MCP_OAUTH_ISOLATED: '1', OTTER_HUB_CONNECTOR_MODE: 'external',
      OTTER_MCP_OAUTH_DIR: vault, OTTER_MCP_EXECUTOR_USER: os.userInfo().username })).toThrow('non-admin executor');
  });
});
