import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  address: '10.20.1.20',
  opened: [] as string[],
  closed: [] as string[],
  servers: [] as Array<EventEmitter & { keepAliveTimeout?: number; headersTimeout?: number }>,
}));

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  networkInterfaces: () => ({ wlan: [{ address: fixture.address, internal: false }] }),
}));

vi.mock('node:https', () => ({
  createServer: () => {
    const server = new class extends EventEmitter {
      listening = false;
      keepAliveTimeout?: number;
      headersTimeout?: number;
      private host = '';
      listen(_port: number, host: string) {
        this.host = host;
        this.listening = true;
        fixture.opened.push(host);
        return this;
      }
      close() {
        this.listening = false;
        fixture.closed.push(this.host);
        return this;
      }
    }();
    fixture.servers.push(server);
    return server;
  },
}));

import { generatePhoneLanIdentity, phoneLan } from './phone-lan.js';

it('retires the previous LAN listener and advertises a renewed DHCP address on the same certificate', async () => {
  fixture.address = '10.20.1.20';
  fixture.opened.length = 0;
  fixture.closed.length = 0;
  fixture.servers.length = 0;
  const data = await mkdtemp(path.join(tmpdir(), 'agentrelay-lan-test-'));
  const identity = await generatePhoneLanIdentity(data);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const listener = phoneLan(4547, Promise.resolve(identity), () => {}, () => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    const original = listener.status();
    expect(original.lanUrls).toEqual(['https://10.20.1.20:4547']);
    fixture.address = '10.20.1.25';
    await vi.advanceTimersByTimeAsync(5000);
    expect(listener.status()).toEqual({ lanUrls: ['https://10.20.1.25:4547'], fingerprint: original.fingerprint });
    expect(fixture.opened).toEqual(['10.20.1.20', '10.20.1.25']);
    expect(fixture.closed).toEqual(['10.20.1.20']);
  } finally {
    listener.close();
    vi.useRealTimers();
    await rm(data, { recursive: true, force: true });
  }
});

it('configures keepalive timeouts and socket keepalive/TCP_NODELAY only for allowed LAN peers', async () => {
  fixture.address = '10.20.1.30';
  fixture.opened.length = 0;
  fixture.closed.length = 0;
  fixture.servers.length = 0;
  const data = await mkdtemp(path.join(tmpdir(), 'agentrelay-lan-socket-test-'));
  const identity = await generatePhoneLanIdentity(data);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const listener = phoneLan(4547, Promise.resolve(identity), () => {}, () => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    const server = fixture.servers[0]!;
    expect(server.keepAliveTimeout).toBe(75_000);
    expect(server.headersTimeout).toBe(80_000);

    const makeSocket = (remoteAddress: string) => Object.assign(new EventEmitter(), {
      remoteAddress,
      destroy: vi.fn(),
      setKeepAlive: vi.fn(),
      setNoDelay: vi.fn(),
    });
    const allowed = makeSocket('::ffff:192.168.1.42');
    server.emit('connection', allowed);
    expect(allowed.destroy).not.toHaveBeenCalled();
    expect(allowed.setKeepAlive).toHaveBeenCalledWith(true, 30_000);
    expect(allowed.setNoDelay).toHaveBeenCalledWith(true);

    const rejected = makeSocket('8.8.8.8');
    server.emit('connection', rejected);
    expect(rejected.destroy).toHaveBeenCalledTimes(1);
    expect(rejected.setKeepAlive).not.toHaveBeenCalled();
    expect(rejected.setNoDelay).not.toHaveBeenCalled();
  } finally {
    listener.close();
    vi.useRealTimers();
    await rm(data, { recursive: true, force: true });
  }
});

it('advertises the current physical LAN before any host-only VM adapters, including after DHCP renewal', async () => {
  const { advertisedLanAddresses } = await import('./phone-lan.js');
  const interfaces = {
    'VMware Network Adapter VMnet1': [{ address: '192.168.179.1' }],
    Ethernet: [{ address: '192.168.10.9' }],
  } as ReturnType<typeof import('node:os').networkInterfaces>;
  expect(advertisedLanAddresses(interfaces, new Set(['192.168.179.1', '192.168.10.9', '192.168.10.7']))).toEqual(['192.168.10.9']);
  expect(advertisedLanAddresses(interfaces, new Set(['192.168.179.1']))).toEqual(['192.168.179.1']);
});
