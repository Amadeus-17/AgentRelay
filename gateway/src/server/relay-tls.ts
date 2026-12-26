import https from 'node:https';
import type { IncomingMessage, RequestListener } from 'node:http';
import type { Duplex } from 'node:stream';
import { relayDenial, relaySockets } from './request-security.js';

export function createRelayTlsServer(cert: Buffer, key: Buffer, app: RequestListener,
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) {
  const server = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, (req, res) => {
    relaySockets.add(req.socket);
    const denied = relayDenial(req.url, false, req.method);
    if (denied) { res.writeHead(denied).end(); return; }
    app(req, res);
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.on('upgrade', (req, socket, head) => {
    relaySockets.add(req.socket);
    const denied = relayDenial(req.url, true);
    if (denied) {
      socket.end(denied === 403 ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    upgrade(req, socket, head);
  });
  return server;
}
