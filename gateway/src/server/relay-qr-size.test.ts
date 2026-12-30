import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { describe, it, expect, vi } from 'vitest';
import { desktopPairing } from './desktop-pairing.js';

const id = () => randomBytes(16).toString('hex');
function issue(count: number) {
  const tickets = Array.from({ length: count }, (_, i) => ({
    id: id(), name: '演示'.repeat(25), host: 'node-' + i + '.example.com',
    port: 443, fingerprint: id() + id(), gatewayId: id(), pairId: id(),
    pairSecret: randomBytes(32).toString('base64url'),
  }));
  const cleared: string[] = [];
  const host = desktopPairing({
    codexStatus: () => 'ready', recheck: () => {}, ownsPhoneSocket: () => false,
    entry: () => ({
      ready: true, urls: [], label: 'fixture', fingerprint: 'a'.repeat(64),
      lanUrls: Array.from({length: 12}, (_, i) => 'https://192.168.1.' + (100+i) + ':4547'), relayReady: true,
    }),
    relay: {
      issuePairTickets: async () => tickets,
      clearPairTickets: opt => { cleared.push(...(opt?.pairIds ?? [])); },
      grantDevice: async () => [], getDeviceRelays: () => [],
    },
  });
  return { workbench: host.workbench, cleared, tickets };
}
describe('pairing QR capacity', () => {
  it.each([1, 8, 16])('keeps just one bootstrap credential from %i online relays', async count => {
    const { workbench, cleared, tickets } = issue(count);
    const spy = vi.spyOn(QRCode, 'toDataURL');
    try {
      const offer = await workbench.offer();
      expect(offer.ok).toBe(true);
      if (!offer.ok) throw Error('offer failed');
      const text = spy.mock.calls[0]![0] as unknown as string;
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1800);
      expect(JSON.parse(text).relays).toEqual([tickets[0]]);
      expect(offer.image).toMatch(/^data:image\/png;base64,/);
      expect(cleared).toEqual(tickets.slice(1).map(t => t.pairId));
      workbench.cancel(offer.offerId);
      expect(cleared).toContain(tickets[0]!.pairId);
    } finally { spy.mockRestore(); }
  });
  it('clears every issued ticket if QR encoding fails', async () => {
    const { workbench, cleared, tickets } = issue(2);
    const spy = vi.spyOn(QRCode, 'toDataURL').mockImplementation(() => { throw Error('encoder'); });
    try {
      expect(await workbench.offer()).toMatchObject({ok:false});
      expect(cleared).toEqual(tickets.map(t=>t.pairId));
    } finally { spy.mockRestore(); }
  });
});
