import { execFile } from 'node:child_process';
import type { Server } from 'node:http';
import { isIPv4, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { systemEnvironment, tailscaleExecutable } from './system-process.js';

type Address = { ip: string; name?: string; adapter?: string };
// An explicit stop/removal is final. A failed CLI probe alone cannot establish it.
export const probeUnavailable = Symbol('Tailscale query failed');
type ProbeResult = Address | undefined | typeof probeUnavailable;

function adapterFor(ip: string): string | undefined {
  try {
    return Object.entries(networkInterfaces()).find(([, entries]) =>
      entries?.some(entry => !entry.internal && entry.address === ip))?.[0];
  } catch { return undefined; }
}
export type PhoneEntry = { ready: boolean; urls: string[]; label: string };
const run = promisify(execFile);

export function isTailnetIPv4(ip: string): boolean {
  return isIPv4(ip) && ip.startsWith('100.') && (+ip.split('.')[1]! >= 64 && +ip.split('.')[1]! <= 127);
}

async function readAddress(): Promise<ProbeResult> {
  const command = tailscaleExecutable();
  if (!command) return;
  const options = { timeout: 4000, windowsHide: true, maxBuffer: 256 * 1024, env: systemEnvironment() };
  try {
    const { stdout } = await run(command, ['ip', '-4'], options);
    const ip = stdout.trim();
    const adapter = isTailnetIPv4(ip) && adapterFor(ip);
    if (!adapter) return;
    const status = JSON.parse((await run(command, ['status', '--json', '--peers=false'], options)).stdout) as {
      BackendState?: string; Self?: { DNSName?: string };
    };
    if (status.BackendState !== 'Running') return;
    const name = status.Self?.DNSName?.replace(/\.$/, '').toLowerCase();
    return name && /^[a-z0-9.-]+\.ts\.net$/.test(name) ? { ip, name, adapter } : { ip, adapter };
  } catch { return probeUnavailable; }
}

export function tailnetListener(server: Server, port: number, resolveAddress: () => Promise<ProbeResult> = readAddress,
  interval = 30_000, currentAdapter = adapterFor) {
  let recheck: ReturnType<typeof setTimeout> | undefined;
  const sockets = new Set<Socket>();
  let address: Address | undefined;
  let closed = false;
  let pending: Promise<void> | undefined;
  let label = '等待 Tailscale 地址';
  server.prependListener('connection', socket => {
    const peer = socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
    if (closed || !isTailnetIPv4(peer) || (recheck && (!address?.adapter || currentAdapter(address.ip) !== address.adapter))) {
      socket.destroy();
      return;
    }
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const closeServer = async () => {
    address = undefined;
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(done => { server.close(() => done()); });
  };
  const update = async () => {
    const result = await resolveAddress();
    if (closed) return;
    const retrying = recheck !== undefined;
    clearTimeout(recheck);
    recheck = undefined;
    if (result === probeUnavailable && !retrying && server.listening && address?.adapter &&
        currentAdapter(address.ip) === address.adapter) {
      // A new phone HTTP request can also use the verified adapter during this recheck.
      label = '正在复查 Tailscale 地址';
      recheck = setTimeout(() => { void refresh(); }, 1000).unref();
      return;
    }
    const next = result === probeUnavailable ? undefined : result;
    if (address && next?.ip === address.ip && next.adapter === address.adapter && server.listening) {
      address = next;
      label = 'Tailscale 手机入口已连接';
      return;
    }
    await closeServer();
    if (!next || !isTailnetIPv4(next.ip) || closed) { label = '等待 Tailscale 地址'; return; }
    const success = await new Promise<boolean>(done => {
      const failed = () => { server.off('listening', ready); done(false); };
      const ready = () => { server.off('error', failed); done(true); };
      server.once('error', failed);
      server.once('listening', ready);
      server.listen(port, next.ip);
    });
    if (closed) { await closeServer(); return; }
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
      return { ready: true, urls: hosts.map(host => 'https://' + host + ':' + port), label };
    },
    owns(socket: Socket): boolean {
      return Boolean(address && socket.localPort === port && socket.localAddress === address.ip
        && isTailnetIPv4(socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''));
    },
    async close() {
      closed = true;
      clearInterval(timer);
      clearTimeout(recheck);
      // Stop existing connections immediately, even while a CLI probe is pending.
      await closeServer();
      await pending;
    },
  };
}
