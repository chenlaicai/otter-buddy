import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, createConnection, type Socket } from 'node:net';
import path from 'node:path';
import { expect, it } from 'vitest';
import { verifyMacPeer } from '../../../src/frameworks/execution/native-mcp-connector';

// Optional profile requires Darwin CLT and Node headers; Linux never loads the addon.
const localMacBuild = process.platform === 'darwin' && !!process.getuid?.() && existsSync('/usr/bin/clang') &&
  existsSync(path.join(execFileSync(process.execPath, ['-p', 'process.config.variables.node_prefix'], { encoding: 'utf8' }).trim(), 'include/node/node_api.h'));

it.skipIf(!localMacBuild)('uses kernel UID for Unix peers and rejects TCP irrespective of local user', async () => {
  execFileSync('bash', ['scripts/build-mcp-peer-uid.sh']);
  const binding = path.resolve('dist/native/mcp-peer-uid.node');
  const uid = process.getuid!();
  const accept = verifyMacPeer(uid, binding);
  const deny = verifyMacPeer(uid + 1, binding);
  const tmp = mkdtempSync('/tmp/mcpu-');
  const socketFile = path.join(tmp, 'sock');
  const server = createServer().listen(socketFile);
  const tcp = createServer().listen(0, '127.0.0.1');
  const clients: Socket[] = [];
  const accepted: Socket[] = [];
  try {
    await Promise.all([once(server, 'listening'), once(tcp, 'listening')]);
    const unixPeer = once(server, 'connection');
    clients.push(createConnection(socketFile));
    const [unix] = await unixPeer;
    accepted.push(unix);
    expect(accept(unix)).toBe(true);
    expect(deny(unix)).toBe(false);
    const address = tcp.address();
    if (!address || typeof address === 'string') throw new Error('no TCP listener');
    const tcpPeer = once(tcp, 'connection');
    clients.push(createConnection(address.port, '127.0.0.1'));
    const [plain] = await tcpPeer;
    accepted.push(plain);
    expect(accept(plain)).toBe(false);
  } finally {
    for (const socket of [...clients, ...accepted]) socket.destroy();
    await Promise.all([server, tcp].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
    rmSync(tmp, { force: true, recursive: true });
  }
});
