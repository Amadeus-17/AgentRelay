import { execFile } from 'node:child_process';
import type { Server } from 'node:http';
import { isIPv4, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

type Address = { ip: string; name?: string };
export type PhoneEntry = { ready: boolean; urls: string[]; label: string; certSha256?: string };
const run = promisify(execFile);

export function isTailnetIPv4(ip: string): boolean {
  return isIPv4(ip) && ip.startsWith('100.') && (+ip.split('.')[1]! >= 64 && +ip.split('.')[1]! <= 127);
}

async function readAddress(): Promise<Address | undefined> {
  const command = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  const options = { timeout: 4000, windowsHide: true, maxBuffer: 256 * 1024 };
  try {
    const { stdout } = await run(command, ['ip', '-4'], options);
    const ip = stdout.trim();
    if (!isTailnetIPv4(ip) || !Object.values(networkInterfaces()).flat().some(entry => entry?.address === ip)) return;
    const status = JSON.parse((await run(command, ['status', '--json'], options)).stdout) as {
      BackendState?: string; Self?: { DNSName?: string };
    };
    if (status.BackendState !== 'Running') return;
    const name = status.Self?.DNSName?.replace(/\.$/, '').toLowerCase();
    return name && /^[a-z0-9.-]+\.ts\.net$/.test(name) ? { ip, name } : { ip };
  } catch { return; }
}

export function tailnetListener(server: Server, port: number, resolveAddress = readAddress, interval = 30_000) {
  const sockets = new Set<Socket>();
  let address: Address | undefined;
  let closed = false;
  let pending: Promise<void> | undefined;
  let label = '等待 Tailscale 地址';
  server.on('connection', socket => {
    const peer = socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
    if (!isTailnetIPv4(peer)) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const closeServer = async () => {
    address = undefined;
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(done => { server.close(() => done()); });
  };
  const update = async () => {
    const next = await resolveAddress();
    if (closed) return;
    if (address && next?.ip === address.ip && server.listening) { address = next; return; }
    await closeServer();
    if (!next || !isTailnetIPv4(next.ip) || closed) { label = '等待 Tailscale 地址'; return; }
    const success = await new Promise<boolean>(done => {
      const failed = () => { server.off('listening', ready); done(false); };
      const ready = () => { server.off('error', failed); done(true); };
      server.once('error', failed);
      server.once('listening', ready);
      server.listen(port, next.ip);
    });
    if (success) {
      address = next;
      label = 'Tailscale 手机入口已连接';
    } else {
      label = 'Tailscale 手机入口绑定失败，稍后重试';
    }
  };
  function refresh() {
    if (!pending) pending = update().finally(() => { pending = undefined; });
    return pending;
  }
  const timer = setInterval(() => { void refresh(); }, interval).unref();
  void refresh();
  return {
    refresh,
    status(): PhoneEntry {
      if (!address || !server.listening) return { ready: false, urls: [], label };
      const hosts = [...(address.name ? [address.name] : []), address.ip];
      return { ready: true, urls: hosts.map(host => 'http://' + host + ':' + port), label };
    },
    owns(socket: Socket): boolean {
      return Boolean(address && socket.localPort === port && socket.localAddress === address.ip
        && isTailnetIPv4(socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''));
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await pending;
      await closeServer();
    },
  };
}
