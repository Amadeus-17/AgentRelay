import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { expect, it, vi } from 'vitest';
import { isTailnetIPv4, probeUnavailable, tailnetListener } from './tailnet-listener.js';

it('shuts down immediately during a pending probe and ignores its late result', async () => {
  class Listener extends EventEmitter {
    listening = false;
    listen = vi.fn(() => { this.listening = true; queueMicrotask(() => this.emit('listening')); });
    close(callback: () => void) { this.listening = false; callback(); }
  }
  const server = new Listener();
  const entry = { ip:'100.64.0.8' };
  let resolve!: (entry: {ip:string}) => void;
  const lookup = vi.fn().mockResolvedValueOnce(entry).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const listener = tailnetListener(server as unknown as Server, 4546, lookup);
  await listener.refresh();
  expect(listener.status().ready).toBe(true);
  const socket = Object.assign(new EventEmitter(), { remoteAddress:'100.65.1.1',
    destroy: vi.fn(), setKeepAlive: vi.fn(), setNoDelay: vi.fn() });
  server.emit('connection', socket);
  void listener.refresh();
  const done = listener.close();
  expect(socket.destroy).toHaveBeenCalledOnce();
  expect(server.listening).toBe(false);
  resolve(entry);
  await done;
  expect(server.listen).toHaveBeenCalledOnce();
  expect(listener.status().ready).toBe(false);
});

it('rejects addresses outside the Tailscale IPv4 allocation', () => {
  expect(['100.64.0.0', '100.127.255.255'].every(isTailnetIPv4)).toBe(true);
  expect(['0.0.0.0', '127.0.0.1', '192.168.10.7', '100.63.0.1', '100.128.0.1'].some(isTailnetIPv4)).toBe(false);
});

it('enables TCP keepalive and TCP_NODELAY only for verified Tailscale peers', async () => {
  class Listener extends EventEmitter {
    listening = false;
    listen() { this.listening = true; queueMicrotask(() => this.emit('listening')); }
    close(callback: () => void) { this.listening = false; callback(); }
  }
  const server = new Listener();
  const link = tailnetListener(server as unknown as Server, 4546, async () => undefined, 60_000);
  try {
    const makeSocket = (remoteAddress: string) => Object.assign(new EventEmitter(), {
      remoteAddress,
      destroy: vi.fn(),
      setKeepAlive: vi.fn(),
      setNoDelay: vi.fn(),
    });
    const allowed = makeSocket('::ffff:100.80.1.9');
    server.emit('connection', allowed);
    expect(allowed.destroy).not.toHaveBeenCalled();
    expect(allowed.setKeepAlive).toHaveBeenCalledWith(true, 30_000);
    expect(allowed.setNoDelay).toHaveBeenCalledWith(true);

    const rejected = makeSocket('192.168.1.50');
    server.emit('connection', rejected);
    expect(rejected.destroy).toHaveBeenCalledTimes(1);
    expect(rejected.setKeepAlive).not.toHaveBeenCalled();
    expect(rejected.setNoDelay).not.toHaveBeenCalled();
  } finally {
    await link.close();
  }
});

it('polls after a lost address and rebinds only to the newly discovered Tailscale IP', async () => {
  class Listener extends EventEmitter {
    listening = false;
    addresses: string[] = [];
    listen(_port: number, ip: string) {
      this.addresses.push(ip);
      this.listening = true;
      queueMicrotask(() => this.emit('listening'));
    }
    close(callback: () => void) {
      this.listening = false;
      callback();
    }
  }
  const server = new Listener();
  let answer: { ip: string; name?: string } | undefined = { ip: '100.80.0.8', name: 'pc.example.ts.net' };
  const link = tailnetListener(server as unknown as Server, 4546, async () => answer, 20);
  try {
    await link.refresh();
    expect(link.status().urls).toEqual(['https://pc.example.ts.net:4546', 'https://100.80.0.8:4546']);
    answer = undefined;
    await expect.poll(() => link.status().ready).toBe(false);
    expect(server.listening).toBe(false);
    answer = { ip: '192.168.10.7' };
    await link.refresh();
    expect(server.addresses).toEqual(['100.80.0.8']);
    answer = { ip: '100.80.0.9' };
    await expect.poll(() => link.status().urls).toEqual(['https://100.80.0.9:4546']);
    expect(server.addresses).toEqual(['100.80.0.8', '100.80.0.9']);
  } finally {
    await link.close();
  }
});

it('retains a live peer for only one failed CLI probe on the verified adapter', async () => {
  const server = Object.assign(new EventEmitter(), {
    listening: false,
    listen() { server.listening = true; queueMicrotask(() => server.emit('listening')); },
    close(done: () => void) { server.listening = false; done(); },
  });
  const address = { ip: '100.80.0.8', adapter: 'Tailscale' };
  let result: typeof address | typeof probeUnavailable | undefined = address;
  let adapter: string | undefined = address.adapter;
  const resolve = async (): Promise<typeof result> => result;
  const link = tailnetListener(server as unknown as Server, 4546, resolve, 60_000, () => adapter);
  const peer = () => {
    const socket = Object.assign(new EventEmitter(), { remoteAddress: '100.80.0.9', setKeepAlive() {}, setNoDelay() {},
      destroy: vi.fn(() => { socket.emit('close'); }) });
    server.emit('connection', socket);
    return socket;
  };
  try {
    await link.refresh();
    const original = peer();
    result = probeUnavailable;
    await link.refresh();
    expect(original.destroy).not.toHaveBeenCalled();
    expect(peer().destroy).not.toHaveBeenCalled();
    adapter = 'Other';
    expect(peer().destroy).toHaveBeenCalledOnce();
    adapter = address.adapter;
    result = address;
    await expect.poll(() => link.status().label, { timeout: 3000 }).toBe('Tailscale 手机入口已连接');
    expect(original.destroy).not.toHaveBeenCalled();
    result = probeUnavailable;
    await link.refresh();
    await link.refresh();
    expect(original.destroy).toHaveBeenCalledOnce();
    expect(link.status().ready).toBe(false);

    for (const changed of ['Other', undefined]) {
      result = address;
      await link.refresh();
      const current = peer();
      adapter = changed;
      result = probeUnavailable;
      await link.refresh();
      expect(current.destroy).toHaveBeenCalledOnce();
    }
    result = address;
    adapter = address.adapter;
    await link.refresh();
    const stopped = peer();
    result = undefined;
    await link.refresh();
    expect(stopped.destroy).toHaveBeenCalledOnce();
  } finally { await link.close(); }
});
