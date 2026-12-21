import { chmodSync, lstatSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { ConnectorWsGateway } from './connector-ws-gateway';

export type VerifyNativePeer = (socket: Duplex) => boolean;

export function verifyMacPeer(expectedUid: number, binding = '../../../native/mcp-peer-uid.node'): VerifyNativePeer {
  // Do not fall back to a header, address, device identity, or token if the binding is absent.
  const { peerUid } = createRequire(import.meta.url)(binding) as {
    peerUid: (fd: number) => number | undefined;
  };
  if (typeof peerUid !== 'function') throw new Error('Native connector peer identity binding is unavailable');
  return socket => {
    // Node 24 exposes the accepted Unix socket fd via its libuv handle, not a public net.Socket API.
    const fd = (socket as Duplex & { _handle?: { fd?: number } })._handle?.fd;
    return Number.isSafeInteger(fd) && fd! >= 0 && peerUid(fd!) === expectedUid;
  };
}

const READY_PATH = '/native-mcp-ready';

/** Refuse to write a new native grant before the protected Hub endpoint is live. */
export function requireNativeMcpHub(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const requestError = () => reject(new Error('Start the native isolated Hub before logging in'));
    const probe = request({ socketPath, path: READY_PATH, signal: AbortSignal.timeout(1000) }, response => {
      response.resume();
      if (response.statusCode === 204) resolve();
      else requestError();
    });
    probe.once('error', requestError).end();
  });
}

export async function listenNativeConnector(socketPath: string, gateway: ConnectorWsGateway): Promise<() => void> {
  const parent = lstatSync(path.dirname(socketPath));
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o7777) !== 0o711) {
    throw new Error('Native connector socket needs a Hub-owned mode 0711 directory');
  }
  const server = createServer((request, response) => response.writeHead(request.url === READY_PATH ? 204 : 404).end());
  server.on('upgrade', (request, socket, head) => {
    const reject = (code: number, reason: string) => socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`);
    void gateway.handleUpgrade(request, socket, head, reject).then(handled => {
      if (!handled) reject(404, 'Not Found');
    }, () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      try { chmodSync(socketPath, 0o666); resolve(); }
      catch (error) { server.close(); reject(error); }
    });
  });
  return () => { server.close(); };
}
