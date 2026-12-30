import { generateKeyPair, randomBytes, X509Certificate } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, RequestListener } from 'node:http';
import { isIPv4, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import forge from 'node-forge';
import { createLanDiscovery } from './lan-discovery.js';
import { isTailnetIPv4 } from './tailnet-listener.js';

export function isPrivateIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

export function allowsPhoneLanPeer(address = ''): boolean {
  const ip = address.replace(/^::ffff:/, '');
  return isPrivateIPv4(ip) || isTailnetIPv4(ip);
}

export async function generatePhoneLanIdentity(dataDir: string) {
  const file = path.join(dataDir, 'phone-lan-identity.json');
  const read = async () => JSON.parse(await readFile(file, 'utf8')) as { cert: string; key: string };
  try { return await read(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const { publicKey, privateKey } = await promisify(generateKeyPair)('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { format: 'pem', type: 'spki' },
    privateKeyEncoding: { format: 'pem', type: 'pkcs1' },
  });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.publicKeyFromPem(publicKey);
  certificate.serialNumber = '01' + randomBytes(16).toString('hex');
  certificate.validity.notBefore = new Date(Date.now() - 24 * 60 * 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 2 * 365 * 24 * 60 * 60_000);
  const name = [{ name: 'commonName', value: 'AgentRelay' }];
  certificate.setSubject(name);
  certificate.setIssuer(name);
  certificate.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'agentrelay.local' }, { type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] },
  ]);
  certificate.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  const identity = { cert: forge.pki.certificateToPem(certificate), key: privateKey };
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dataDir, '.phone-lan-' + randomBytes(12).toString('hex'));
  await writeFile(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return await read();
    throw error;
  } finally {
    await unlink(temporary);
  }
  return identity;
}

// Keep listening on routed private networks, but advertise physical LAN
// addresses before host-only VM networks. Network names are never identities.
export function advertisedLanAddresses(interfaces: ReturnType<typeof networkInterfaces>, listening: Set<string>) {
  const preferred: string[] = [];
  const virtual: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    const target = /VMware Network Adapter VMnet|VirtualBox Host-Only|vEthernet \((?:WSL|Default Switch)/i.test(name)
      ? virtual : preferred;
    for (const { address } of entries ?? []) if (listening.has(address)) target.push(address);
  }
  return [...new Set(preferred.length ? preferred : virtual)];
}

export function phoneLan(port: number, identity: Promise<{ cert: string; key: string }>, request: RequestListener,
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void, discoveryEnabled = true) {
  const servers = new Map<string, { server: Server; sockets: Set<Socket> }>();
  let fingerprint: string | undefined;
  let closed = false;
  let refreshing = false;
  const failures = new Map<string, { attempts: number; nextAt: number }>();
  let interfaces: ReturnType<typeof networkInterfaces> = {};
  const advertised = () => advertisedLanAddresses(interfaces,
    new Set([...servers].filter(([, { server }]) => server.listening).map(([ip]) => ip)));
  const startDiscovery = () => createLanDiscovery({
    port,
    getSnapshot: () => ({
      fingerprint,
      ips: advertised(),
    }),
  });
  let discovery = discoveryEnabled ? startDiscovery() : undefined;
  function setDiscoveryEnabled(enabled: boolean) {
    if (closed || Boolean(discovery) === enabled) return;
    if (!enabled) discovery?.close();
    discovery = enabled ? startDiscovery() : undefined;
  }
  const credentials = identity.catch(() => {
    console.error('[LAN] 无法读取或生成局域网证书，请检查网关数据目录。');
    return null;
  });

  async function refresh() {
    if (refreshing || closed) return;
    refreshing = true;
    try {
      const options = await credentials;
      if (!options || closed) return;
      fingerprint ??= new X509Certificate(options.cert).fingerprint256.replaceAll(':', '').toLowerCase();
      interfaces = networkInterfaces();
      const addresses = new Set(Object.values(interfaces).flatMap(entries =>
        (entries ?? []).filter(entry => !entry.internal && isPrivateIPv4(entry.address)).map(entry => entry.address)));
      for (const [ip, listener] of servers) {
        if (!addresses.has(ip)) {
          servers.delete(ip);
          stop(listener);
        }
      }
      for (const ip of addresses) {
        if (servers.has(ip) || (failures.get(ip)?.nextAt ?? 0) > Date.now()) continue;
        const server = createServer({ ...options, minVersion: 'TLSv1.2' }, request);
        server.keepAliveTimeout = 75_000;
        server.headersTimeout = 80_000;
        const sockets = new Set<Socket>();
        servers.set(ip, { server, sockets });
        server.prependListener('connection', (socket: Socket) => {
          if (closed || !allowsPhoneLanPeer(socket.remoteAddress)) { socket.destroy(); return; }
          socket.setKeepAlive(true, 30_000);
          socket.setNoDelay(true);
          sockets.add(socket);
          socket.once('close', () => sockets.delete(socket));
        });
        server.on('upgrade', upgrade);
        server.on('error', error => {
          servers.delete(ip);
          const attempts = (failures.get(ip)?.attempts ?? 0) + 1;
          failures.set(ip, { attempts, nextAt: Date.now() + Math.min(300_000, 5000 * 2 ** Math.min(6, attempts)) });
          discovery?.update();
          console.error('[LAN] HTTPS 监听失败:', error.message);
        });
        server.once('listening', () => {
          if (closed || servers.get(ip)?.server !== server) { server.close(); return; }
          failures.delete(ip);
          discovery?.update();
        });
        server.listen(port, ip);
      }
      for (const ip of failures.keys()) if (!addresses.has(ip)) failures.delete(ip);
      discovery?.update();
    } catch {
      console.error('[LAN] 无法启用局域网 HTTPS，请检查证书和私钥。');
    } finally { refreshing = false; }
  }

  function stop({ server, sockets }: { server: Server; sockets: Set<Socket> }) {
    server.close();
    for (const socket of sockets) socket.destroy();
  }

  const timer = setInterval(() => void refresh(), 5_000).unref();
  void refresh();
  return {
    refresh,
    setDiscoveryEnabled,
    discoveryActive: () => discovery?.active() ?? false,
    owns(socket: Socket) {
      const address = socket.localAddress?.replace(/^::ffff:/, '');
      return Boolean(address && socket.localPort === port && servers.get(address)?.server.listening && allowsPhoneLanPeer(socket.remoteAddress));
    },
    status() {
      const lanUrls = advertised().slice(0, 12).map(ip => `https://${ip}:${port}`);
      return { lanUrls, ...(lanUrls.length && fingerprint ? { fingerprint } : {}) };
    },
    close() {
      closed = true;
      clearInterval(timer);
      discovery?.close();
      for (const listener of servers.values()) stop(listener);
      servers.clear();
    },
  };
}
