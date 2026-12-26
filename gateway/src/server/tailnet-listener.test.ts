import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { expect, it } from 'vitest';
import { isTailnetIPv4, tailnetListener } from './tailnet-listener.js';

it('rejects addresses outside the Tailscale IPv4 allocation', () => {
  expect(['100.64.0.0', '100.127.255.255'].every(isTailnetIPv4)).toBe(true);
  expect(['0.0.0.0', '127.0.0.1', '192.168.3.7', '100.63.0.1', '100.128.0.1'].some(isTailnetIPv4)).toBe(false);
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
    expect(link.status().urls).toEqual(['http://pc.example.ts.net:4546', 'http://100.80.0.8:4546']);
    answer = undefined;
    await expect.poll(() => link.status().ready).toBe(false);
    expect(server.listening).toBe(false);
    answer = { ip: '192.168.3.7' };
    await link.refresh();
    expect(server.addresses).toEqual(['100.80.0.8']);
    answer = { ip: '100.80.0.9' };
    await expect.poll(() => link.status().urls).toEqual(['http://100.80.0.9:4546']);
    expect(server.addresses).toEqual(['100.80.0.8', '100.80.0.9']);
  } finally {
    await link.close();
  }
});
