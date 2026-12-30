import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { ActionLedger } from './action-ledger.js';
import { createPeerHub } from './peer-hub.js';
import { EventJournal } from './event-journal.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { MetadataReader } from './bootstrap.js';
import { QuestionTracker } from './question-tracker.js';
import { SessionConnections } from './session-connections.js';
import { desktopWorkbenchRouter } from './desktop-workbench.js';
import { isValidRelayHost, normalizeRelayHost } from './relay-protocol.js';
import { createRelayStore, RELAY_STORE_FILENAME } from './relay-store.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!();
  }
});

interface ConformanceFixture {
  storeIsolation: { production: string; standaloneCheck: string };
  hostValidation: Array<{
    host: string;
    category: string;
    expectedProd: boolean;
    expectedAllowLoopback: boolean;
  }>;
  legacyMigration: {
    controlValidHost: string;
    quarantinedLegacyHosts: string[];
    corruptPayloads: string[];
  };
}

function loadSharedFixture(): ConformanceFixture {
  const fixturePath = path.resolve(import.meta.dirname, '../shared/__fixtures__/relay-conformance-vectors.json');
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as ConformanceFixture;
}

class FakeMobilePeer {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }
}

const CONV_ID = '11111111-1111-4111-8111-111111111111';
const REV_ID = '22222222-2222-4222-8222-222222222222';
const OP_ID_1 = '00000000-0000-4000-8000-000000000001';
const OP_ID_2 = '00000000-0000-4000-8000-000000000002';
const OP_ID_3 = '00000000-0000-4000-8000-000000000003';

describe('AR-GATEWAY-REFACTOR-1230 Batch 3: lastMobileReceiptAt & shared conformance fixture', () => {
  it('tracks lastMobileReceiptAt strictly on actual authenticated mobile action receipts (never on ping/read/failed writes)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ar-b3-receipt-'));
    cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

    const receipts: string[] = [];
    let lastMobileReceiptAt: string | null = null;
    const codexRequests: Array<{ method: string; params: unknown }> = [];
    const providerCalls: Array<{ method: string; params: unknown }> = [];

    const metadataReader = new MetadataReader(async (method, params) => {
      codexRequests.push({ method, params });
      if (method === 'thread/read') return { thread: { id: 't1', turns: [] } };
      if (method === 'turn/start') return { turn: { id: 'turn-1' } };
      return {};
    });

    const hub = createPeerHub({
      codexBridge: {
        getBinary: () => 'codex',
        getStatus: () => 'ready',
        ensureStarted: async () => {},
        getPendingServerRequests: () => [],
        respondToServerRequest: async () => {},
      },
      eventJournal: new EventJournal(),
      questionTracker: new QuestionTracker(),
      metadataReader,
      workspaceSnapshots: { action: () => {} },
      ephemeralChats: new EphemeralChats(async () => {}),
      pushNotifications: { watch: () => {} },
      queueDispatcher: { track: async () => {} },
      sessionConnections: new SessionConnections(),
      actionLedger: new ActionLedger(path.join(dir, 'ledger')),
      authorizeMobileDirectory: async () => {},
      providerRpc: async (method, params) => {
        providerCalls.push({ method, params });
        if (method === 'provider/antigravity/send') {
          return { provider: 'antigravity', opId: OP_ID_1, conversationId: CONV_ID, status: 'failed', error: 'busy' };
        }
        if (method === 'provider/claude/send') {
          return { provider: 'claude', opId: OP_ID_2, kind: 'send', conversationId: CONV_ID, status: 'accepted' };
        }
        return { ok: true };
      },
      onMobileActionReceipt: (atIso) => {
        lastMobileReceiptAt = atIso;
        receipts.push(atIso);
      },
    });

    const peer = new FakeMobilePeer();
    hub.connectClient(peer as unknown as WebSocket, () => true, 'mobile', {
      sid: 'sid-1',
      appKey: 'a'.repeat(64),
      transport: '自建中继',
      relayNodeName: 'HK-Test',
    });

    // 1. Starts null; ping and read-only RPCs MUST NOT populate lastMobileReceiptAt
    expect(lastMobileReceiptAt).toBeNull();
    await hub.handleClientMessage(peer as unknown as WebSocket, JSON.stringify({ type: 'ping' }));
    await hub.handleClientMessage(
      peer as unknown as WebSocket,
      JSON.stringify({ type: 'rpc', id: 'r1', method: 'thread/read', params: { threadId: 't1', includeTurns: false } }),
    );
    expect(peer.sent.at(-1)).toMatchObject({ type: 'rpc.result', id: 'r1' });
    expect(codexRequests.map(c => c.method)).toEqual(['thread/read']);
    expect(lastMobileReceiptAt).toBeNull();

    // 2. Valid provider/antigravity/send that REACHES providerRpc and returns status='failed' MUST NOT record receipt
    await hub.handleClientMessage(
      peer as unknown as WebSocket,
      JSON.stringify({
        type: 'rpc',
        id: 'r2',
        method: 'provider/antigravity/send',
        params: {
          conversationId: CONV_ID,
          opId: OP_ID_1,
          mode: 'idle',
          revision: REV_ID,
          text: 'hi',
        },
      }),
    );
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0]?.method).toBe('provider/antigravity/send');
    expect(peer.sent.at(-1)).toMatchObject({
      type: 'rpc.result',
      id: 'r2',
      result: { provider: 'antigravity', opId: OP_ID_1, status: 'failed' },
    });
    expect(lastMobileReceiptAt).toBeNull();
    expect(receipts).toHaveLength(0);

    // 3. Valid provider/claude/send that reaches providerRpc and returns status='accepted' updates lastMobileReceiptAt
    await hub.handleClientMessage(
      peer as unknown as WebSocket,
      JSON.stringify({
        type: 'rpc',
        id: 'r3',
        method: 'provider/claude/send',
        params: {
          conversationId: CONV_ID,
          opId: OP_ID_2,
          text: 'continue',
        },
      }),
    );
    expect(providerCalls).toHaveLength(2);
    expect(providerCalls[1]?.method).toBe('provider/claude/send');
    expect(peer.sent.at(-1)).toMatchObject({
      type: 'rpc.result',
      id: 'r3',
      result: { provider: 'claude', opId: OP_ID_2, status: 'accepted' },
    });
    expect(typeof lastMobileReceiptAt).toBe('string');
    expect(Date.parse(lastMobileReceiptAt!)).toBeGreaterThan(0);
    expect(receipts).toHaveLength(1);

    // 4. Valid Codex action-bearing turn/start RPC reaches metadataReader and updates lastMobileReceiptAt again
    await hub.handleClientMessage(
      peer as unknown as WebSocket,
      JSON.stringify({
        type: 'rpc',
        id: 'r4',
        actionId: OP_ID_3,
        method: 'turn/start',
        params: {
          threadId: 't1',
          clientUserMessageId: 'msg-1',
          input: [{ type: 'text', text: 'hello' }],
        },
      }),
    );
    expect(codexRequests.map(c => c.method)).toEqual(['thread/read', 'turn/start']);
    expect(peer.sent.at(-1)).toMatchObject({
      type: 'rpc.result',
      id: 'r4',
      result: { turn: { id: 'turn-1' } },
    });
    expect(receipts).toHaveLength(2);

    // 5. Desktop workbench router accepts getLastMobileReceiptAt
    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const routerWithReceipt = desktopWorkbenchRouter({
      desktopToken: 'tok-test',
      port: 4545,
      version: '0.8.2',
      startedAt: new Date().toISOString(),
      lifetime: ac.signal,
      ownsPhoneSocket: () => false,
      readSession: () => null,
      isPasswordConfigured: () => true,
      getConnections: () => hub.getConnectionSummary(),
      getLastMobileReceiptAt: () => lastMobileReceiptAt,
      getNetworkStatus: () => ({
        phoneLanReady: true,
        lanUrls: [],
        tailscaleUrls: [],
        relayReady: true,
        relayConnectedCount: 1,
      }),
      getDevices: () => [],
      readRecentLogs: async () => ({ lines: [], files: [] }),
      codex: {
        getStatus: () => 'ready',
        list: async () => ({ data: [], nextCursor: null }),
        history: async () => ({ items: [] }),
        getPendingServerRequests: () => [],
        getPendingQuestionIds: () => new Set(),
      },
      antigravity: {
        statusSnapshot: async () => ({ status: 'ready', label: '已连接', capabilities: {} }),
        list: async () => ({ conversations: [] }),
        history: async () => ({ items: [] }),
      },
      claude: {
        statusSnapshot: async () => ({ status: 'ready', label: '已连接', capabilities: {} }),
        list: async () => ({ conversations: [] }),
        history: async () => ({ items: [] }),
      },
    });
    expect(routerWithReceipt).toBeDefined();
  });

  it('satisfies all shared relay-conformance-vectors.json host, legacy migration, corrupt read-only, and file isolation rules', () => {
    const fixture = loadSharedFixture();
    expect(fixture.storeIsolation.production).toBe(RELAY_STORE_FILENAME);
    expect(fixture.storeIsolation.production).not.toBe(fixture.storeIsolation.standaloneCheck);
    expect(fixture.hostValidation.length).toBeGreaterThanOrEqual(20);

    for (const vec of fixture.hostValidation) {
      expect(isValidRelayHost(vec.host, { allowLoopback: false }), `prod isValidRelayHost(${vec.host})`).toBe(vec.expectedProd);
      expect(isValidRelayHost(vec.host, { allowLoopback: true }), `loopback isValidRelayHost(${vec.host})`).toBe(vec.expectedAllowLoopback);
      if (vec.expectedProd) {
        expect(normalizeRelayHost(vec.host, { allowLoopback: false })).not.toBeNull();
      }
    }

    // Legacy migration: all 4 legacy hosts quarantined while valid sibling remains active
    const migDir = mkdtempSync(path.join(tmpdir(), 'ar-b3-mig-'));
    cleanups.push(() => { try { rmSync(migDir, { recursive: true, force: true }); } catch {} });
    const nodes = [
      {
        id: 'valid-ctrl',
        name: 'Valid',
        host: fixture.legacyMigration.controlValidHost,
        port: 443,
        fingerprint: 'a'.repeat(64),
        gatewayId: 'b'.repeat(32),
        gatewaySecret: 'S'.repeat(43),
        enabled: true,
      },
      ...fixture.legacyMigration.quarantinedLegacyHosts.map((host, idx) => ({
        id: `legacy-${idx}`,
        name: `Legacy ${idx}`,
        host,
        port: 443,
        fingerprint: 'c'.repeat(64),
        gatewayId: String(idx + 1).padStart(32, '0'),
        gatewaySecret: 'L'.repeat(43),
        enabled: true,
      })),
    ];
    writeFileSync(
      path.join(migDir, RELAY_STORE_FILENAME),
      JSON.stringify({ version: 1, nodes, deviceGrants: {} }, null, 2) + '\n',
      'utf8',
    );
    const store = createRelayStore(migDir, Date.now, { allowLoopback: false });
    expect(store.getStoreStatus()).toBe('degraded_legacy_nodes');
    expect(store.listNodes().filter(n => n.enabled && !n.quarantined).map(n => n.id)).toEqual(['valid-ctrl']);
    expect(store.listNodes().filter(n => n.quarantined).map(n => n.host)).toEqual(
      fixture.legacyMigration.quarantinedLegacyHosts,
    );

    // Corrupt payloads preserved byte-for-byte
    for (const payload of fixture.legacyMigration.corruptPayloads) {
      const cDir = mkdtempSync(path.join(tmpdir(), 'ar-b3-corrupt-'));
      cleanups.push(() => { try { rmSync(cDir, { recursive: true, force: true }); } catch {} });
      const filePath = path.join(cDir, RELAY_STORE_FILENAME);
      writeFileSync(filePath, payload, 'utf8');
      const corruptStore = createRelayStore(cDir, Date.now, { allowLoopback: false });
      expect(corruptStore.getStoreStatus()).toBe('corrupt_readonly');
      expect(readFileSync(filePath, 'utf8')).toBe(payload);
    }
  });
});
