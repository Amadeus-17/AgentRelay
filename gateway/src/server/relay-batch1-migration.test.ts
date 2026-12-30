import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { normalizeRelayHost } from './relay-protocol.js';
import {
  createRelayStore,
  MAX_RELAY_STORE_BYTES,
  RELAY_NODE_QUARANTINED_ERROR,
  RELAY_STORE_FILENAME,
} from './relay-store.js';

const FIXTURE_PATH = path.resolve(import.meta.dirname, '../shared/__fixtures__/relay-conformance-vectors.json');
const CONFORMANCE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {
  storeIsolation: { production: string; standaloneCheck: string };
  hostValidation: Array<{ host: string; category: string; expectedProd: boolean; expectedAllowLoopback: boolean }>;
  legacyMigration: { controlValidHost: string; quarantinedLegacyHosts: string[]; corruptPayloads: string[] };
};

const VALID_FP = 'b'.repeat(64);
const VALID_GW_ID = 'a'.repeat(32);
const VALID_SECRET = 'z'.repeat(43);

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe('AR-GATEWAY-REFACTOR-1230 Batch 1: relay-store migration, quarantine & capacity boundary', () => {
  it('matches all shared hostValidation conformance vectors (prod + allowLoopback)', () => {
    expect(CONFORMANCE.storeIsolation.production).toBe(RELAY_STORE_FILENAME);
    expect(CONFORMANCE.storeIsolation.standaloneCheck).toBe('relay-servers.json');
    expect(CONFORMANCE.hostValidation.length).toBeGreaterThanOrEqual(19);
    for (const row of CONFORMANCE.hostValidation) {
      expect(normalizeRelayHost(row.host, { allowLoopback: false }) !== null, `prod:${row.host}`).toBe(row.expectedProd);
      expect(normalizeRelayHost(row.host, { allowLoopback: true }) !== null, `loop:${row.host}`).toBe(row.expectedAllowLoopback);
    }
  });

  it('quarantines legacy 0.8.1 disallowed hosts per-node while keeping sibling valid nodes usable and original record preserved', () => {
    for (const legacyHost of CONFORMANCE.legacyMigration.quarantinedLegacyHosts) {
      const dir = makeTempDir('ar-b1-legacy-');
      const filePath = path.join(dir, RELAY_STORE_FILENAME);
      const legacyPayload = {
        version: 1,
        nodes: [
          {
            id: 'node-valid',
            name: 'HK Valid',
            host: 'relay.example.org',
            port: 443,
            fingerprint: VALID_FP,
            gatewayId: VALID_GW_ID,
            gatewaySecret: VALID_SECRET,
            enabled: true,
          },
          {
            id: 'node-legacy',
            name: 'Legacy Node',
            host: legacyHost,
            port: 443,
            fingerprint: VALID_FP,
            gatewayId: 'c'.repeat(32),
            gatewaySecret: VALID_SECRET,
            enabled: false,
          },
        ],
        deviceGrants: {},
      };
      const originalText = `${JSON.stringify(legacyPayload, null, 2)}\n`;
      writeFileSync(filePath, originalText, 'utf8');
      const beforeBytes = readFileSync(filePath);

      const store = createRelayStore(dir, Date.now, { allowLoopback: false });
      expect(store.isHealthy()).toBe(true);
      expect(store.getStoreStatus()).toBe('degraded_legacy_nodes');
      expect(store.hasQuarantinedNodes()).toBe(true);
      // Opening must never overwrite the file on disk.
      expect(beforeBytes.equals(readFileSync(filePath))).toBe(true);

      const nodes = store.listNodes();
      expect(nodes).toHaveLength(2);
      const validNode = nodes.find(n => n.id === 'node-valid')!;
      const legacyNode = nodes.find(n => n.id === 'node-legacy')!;
      expect(validNode.quarantined).toBeUndefined();
      expect(legacyNode.quarantined).toBe(true);
      expect(legacyNode.quarantineReason).toBe('invalid_host');
      expect(legacyNode.host).toBe(legacyHost);

      // Cannot enable quarantined node without fixing host first.
      const enableAttempt = store.toggleNode('node-legacy', true);
      expect(enableAttempt.ok).toBe(false);
      if (!enableAttempt.ok) expect(enableAttempt.error).toBe(RELAY_NODE_QUARANTINED_ERROR);

      // Saving a third valid node succeeds AND preserves the legacy node raw record (never silently drops it).
      const addOther = store.saveNode({
        name: 'Other Valid',
        host: 'other.example.org',
        port: 443,
        fingerprint: VALID_FP,
        gatewayId: 'd'.repeat(32),
        gatewaySecret: VALID_SECRET,
        enabled: false,
      });
      expect(addOther.ok).toBe(true);
      const reopenedBeforeFix = createRelayStore(dir, Date.now, { allowLoopback: false });
      expect(reopenedBeforeFix.isHealthy()).toBe(true);
      expect(reopenedBeforeFix.listNodes()).toHaveLength(3);
      expect(reopenedBeforeFix.getNode('node-legacy')?.host).toBe(legacyHost);
      expect(reopenedBeforeFix.getNode('node-legacy')?.quarantined).toBe(true);

      // Repairing the legacy node's host clears quarantine cleanly.
      const repaired = reopenedBeforeFix.saveNode({
        id: 'node-legacy',
        name: 'Legacy Node Fixed',
        host: 'fixed.example.org',
        port: 443,
        fingerprint: VALID_FP,
        gatewayId: 'c'.repeat(32),
        enabled: true,
      });
      expect(repaired.ok).toBe(true);
      if (repaired.ok) {
        expect(repaired.node.quarantined).toBeUndefined();
        expect(repaired.node.host).toBe('fixed.example.org');
      }
      expect(reopenedBeforeFix.getStoreStatus()).toBe('healthy');
    }
  });

  it('keeps corrupt JSON and unsupported schema strictly read-only without overwriting', () => {
    for (const raw of CONFORMANCE.legacyMigration.corruptPayloads) {
      const dir = makeTempDir('ar-b1-corrupt-');
      const filePath = path.join(dir, RELAY_STORE_FILENAME);
      writeFileSync(filePath, raw, 'utf8');
      const before = readFileSync(filePath);
      const store = createRelayStore(dir, Date.now, { allowLoopback: false });
      expect(store.isHealthy()).toBe(false);
      expect(store.getStoreStatus()).toBe('corrupt_readonly');
      expect(store.listNodes()).toEqual([]);
      expect(store.saveNode({
        name: 'New',
        host: 'relay.example.org',
        port: 443,
        fingerprint: VALID_FP,
        gatewayId: VALID_GW_ID,
        gatewaySecret: VALID_SECRET,
      }).ok).toBe(false);
      expect(before.equals(readFileSync(filePath))).toBe(true);
    }
  });

  it('rejects writes exceeding 256 KiB before touching disk so reopened store always remains healthy (check-large-store boundary)', () => {
    const dir = makeTempDir('ar-b1-limit-');
    const filePath = path.join(dir, RELAY_STORE_FILENAME);
    const initial = createRelayStore(dir, Date.now, { allowLoopback: false });
    for (let i = 0; i < 16; i++) {
      const saved = initial.saveNode({
        name: '测'.repeat(64),
        host: `${'a'.repeat(60)}.${'a'.repeat(60)}.${'a'.repeat(60)}.r${i}.example.org`,
        port: 443,
        fingerprint: VALID_FP,
        gatewayId: (i + 1).toString(16).padStart(32, '0'),
        gatewaySecret: VALID_SECRET,
        enabled: true,
      });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        initial.updateVerifyResult(saved.node.id, {
          lastVerifiedAt: 1700000000000,
          lastVerifyRttMs: 500,
          lastError: '测试'.repeat(110),
        });
      }
    }

    const payload = JSON.parse(readFileSync(filePath, 'utf8')) as {
      version: 1;
      nodes: unknown[];
      deviceGrants: Record<string, { deviceId: string; deviceSecret: string; createdAt: number }>;
    };
    const key = (i: number) => i.toString(16).padStart(64, '0');
    let overflowIdx = -1;
    for (let i = 1; i < 2000; i++) {
      payload.deviceGrants[key(i)] = {
        deviceId: i.toString(16).padStart(32, '0'),
        deviceSecret: 'X'.repeat(43),
        createdAt: 1700000000000,
      };
      const bytes = Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      if (bytes > MAX_RELAY_STORE_BYTES) {
        delete payload.deviceGrants[key(i)];
        overflowIdx = i;
        break;
      }
    }
    expect(overflowIdx).toBeGreaterThan(800);
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

    const store = createRelayStore(dir, Date.now, { allowLoopback: false });
    expect(store.isHealthy()).toBe(true);
    const beforeSize = statSync(filePath).size;
    expect(beforeSize).toBeLessThanOrEqual(MAX_RELAY_STORE_BYTES);

    // Adding the next grant crosses 256 KiB -> must fail safely without writing or corrupting memory!
    const denied = store.ensureDeviceGrant(key(overflowIdx));
    expect(denied).toBeNull();
    expect(statSync(filePath).size).toBe(beforeSize);
    expect(store.isHealthy()).toBe(true);
    expect(store.getDeviceGrant(key(overflowIdx))).toBeUndefined();

    // Reopening from disk MUST stay healthy with all 16 nodes intact!
    const reopened = createRelayStore(dir, Date.now, { allowLoopback: false });
    expect(reopened.isHealthy()).toBe(true);
    expect(reopened.listNodes()).toHaveLength(16);
  });
});
