#!/usr/bin/env node
// USB test process only. Run in the same WSL user as Desktop, never inside the installed gateway.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopSession, managedSession } from './desktop-phone-session.mjs';
import { requireLab } from './desktop-loopback-protocol.mjs';

const [directory, id, seed, controls] = process.argv.slice(2);
const info = await fs.lstat(directory);
requireLab(process.platform === 'linux' && info.isDirectory() && (info.mode & 0o077) === 0 &&
  info.uid === process.getuid() && await fs.realpath(directory) === directory);
const core = name => import(pathToFileURL(path.join(process.env.AGENTRELAY_DESKTOP_LAB_BUILD,
  'server/providers/claude', name + '.js')).href);
const { ClaudeOperations } = await core('operations');
const { parseId } = await core('state');
const desk = await desktopSession(id, seed, controls === '--controls' ? directory : undefined);
const cwd = await fs.mkdtemp(path.join(directory, 'test-'));
const managed = await managedSession(cwd);
const secret = randomBytes(32).toString('hex');
const journal = new ClaudeOperations(path.join(directory, 'operations'));
const active = new Set();
let last = Date.now(), closing = false;
async function request(input) {
  requireLab(input?.secret === secret);
  last = Date.now();
  const { mode, action, sessionId, opId, text, images, model, turn, requestId, allow, askRead } = input;
  if (action === 'shutdown') { setTimeout(() => void quit(), 200); return { ok: true }; }
  requireLab(mode === 'desktop' || mode === 'managed');
  const target = mode === 'desktop' ? desk : managed;
  if (action === 'state') return { ok: true, data: await target.state() };
  requireLab(target.id === sessionId && !active.has(mode) && opId === parseId(opId));
  requireLab(['send','stop','respond'].includes(action) || (mode === 'managed' && action === 'model'));
  if (action === 'send') requireLab(typeof text === 'string' && !text.includes('\0') && text.length <= 32000 &&
    (text.trim() || (Array.isArray(images) && images.length)));
  const command = { action, opId, text, images, model, turn, requestId, allow, askRead };
  active.add(mode);
  try {
    const receipt = await journal.run(opId, action === 'model' ? 'send' : action, sessionId, command, async () => {
      await target.act(command);
      return sessionId;
    });
    return { ok: ['accepted','applied'].includes(receipt.status), status: receipt.status };
  } finally { active.delete(mode); }
}

// A single bounded request per connection. No CORS, web server, exposed LAN
// interface, credentials in APK, or automatic write retries on disconnect.
const server = net.createServer(socket => {
  socket.setTimeout(25000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  let length = 0, submitted = false;
  const chunks = [];
  socket.on('data', data => {
    if (submitted || (length += data.length) > 2400000) return socket.destroy();
    chunks.push(data);
    if (!data.includes(10)) return;
    submitted = true;
    Promise.resolve().then(() => request(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      .then(response => socket.end(JSON.stringify(response) + '\n'))
      .catch(() => socket.end('{"ok":false,"status":"unavailable"}\n'));
  });
});
server.maxConnections = 8;
async function quit() {
  if (closing) return;
  closing = true;
  server.close();
  await Promise.allSettled([desk.close(), managed.close()]);
  await fs.unlink(path.join(directory, 'connection.json')).catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => void quit());
process.on('SIGINT', () => void quit());
setInterval(() => { if (Date.now() - last > 30 * 60 * 1000) void quit(); }, 30000).unref();
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  await fs.writeFile(path.join(directory, 'connection.json'), JSON.stringify({ secret, port }), { flag:'wx', mode:0o600 });
  console.log('USB test ready');
});
