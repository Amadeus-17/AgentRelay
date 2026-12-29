import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAntigravityQuotaReader, quotaProcessEnvironment, readLocalQuota, readQuotaSnapshot } from './quota.js';

const now = Date.parse('2026-12-02T14:15:00Z');
const reset = '2026-12-02T18:15:00Z';
const local = 'C:\\Users\\TestUser\\AppData\\Local';
const config = {
  scope: 'global' as const,
  directory: local + '\\DeskDuo\\AntigravityBridge',
  installationId: '00000000-0000-4000-8000-000000000001',
};

function fixture(groups: unknown[] = [
  { name: 'Gemini Models', buckets: [
    { window: '5h', remaining_fraction: 0.72, reset_time: reset },
    { window: 'weekly', remaining_fraction: 0.91 },
    { window: 'weekly', remaining_fraction: 0 },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { window: 'weekly', remaining_fraction: 0, reset_time: reset },
    { window: '5h', remaining_fraction: null },
  ] },
  { name: 'Other', buckets: [{ window: 'day', remaining_fraction: 0.1 }] },
]) {
  return { status: 'SUCCESS', num_turns: 0, conversation_id: '', usage: { total_tokens: 0 },
    command: { name: 'usage', data: { groups } } };
}

it('normalizes only explicit duration buckets and preserves the observation and reset times', () => {
  expect(readQuotaSnapshot(fixture(), now)).toEqual({
    observedAt: new Date(now).toISOString(),
    bars: [
      { label: 'Gemini', minutes: 300, usedPercent: 28, resetsAt: Date.parse(reset) / 1000 },
      { label: 'Gemini', minutes: 10080, usedPercent: 9 },
      { label: 'Claude / GPT', minutes: 10080, usedPercent: 100, resetsAt: Date.parse(reset) / 1000 },
    ],
  });
});

it('rejects generation-shaped, failed or malformed data without fabricating percentages', () => {
  expect(readQuotaSnapshot({ ...fixture(), num_turns: 1 }, now)).toBeNull();
  expect(readQuotaSnapshot({ ...fixture(), conversation_id: 'some-conversation' }, now)).toBeNull();
  expect(readQuotaSnapshot({ ...fixture(), usage: { total_tokens: 5 } }, now)).toBeNull();
  expect(readQuotaSnapshot({ ...fixture(), status: 'ERROR' }, now)).toBeNull();
  expect(readQuotaSnapshot(fixture([{ name: 'Gemini Models', buckets: [
    { window: '5h', remaining_fraction: '0.7' },
    { window: 'weekly', remaining_fraction: 1.1 },
    { window: 'unspecified', remaining_fraction: 0.2, reset_time: reset },
  ] }]), now)).toBeNull();
});

it('restricts the shared CLI account query to the installed local user without cloud overrides', async () => {
  const run = vi.fn(async () => fixture());
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: local };
  const read = createAntigravityQuotaReader({ env, clock: () => now, platform: 'win32', run });
  expect(await read({ ...config, installationId: undefined })).toBeNull();
  expect(await read({ ...config, scope: 'project' })).toBeNull();
  expect(await read({ ...config, directory: 'C:\\OtherUser\\AntigravityBridge' })).toBeNull();
  env.google_application_credentials = 'synthetic-override';
  expect(await read(config)).toBeNull();
  expect(run).not.toHaveBeenCalled();
  delete env.google_application_credentials;
  env.AGY_ADC_AUTH = 'true';
  expect(await read(config)).toBeNull();
  expect(run).not.toHaveBeenCalled();
  delete env.AGY_ADC_AUTH;
  expect(await read(config)).not.toBeNull();
  expect(run).toHaveBeenCalledExactlyOnceWith(local + '\\agy\\bin\\agy.exe');
});

it('shares concurrent reads, retains the real observation time and fails closed after expiry', async () => {
  let time = now;
  const run = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(fixture()).mockRejectedValue(new Error('offline'));
  const read = createAntigravityQuotaReader({ env: { LOCALAPPDATA: local }, clock: () => time, platform: 'win32', run });
  const [one, two] = await Promise.all([read(config), read(config)]);
  expect(one).toBe(two);
  expect(run).toHaveBeenCalledTimes(1);
  time += 60_000;
  expect(await read(config)).toBe(one);
  time += 60_000;
  expect(await read(config)).toBeNull();
  expect(await read(config)).toBeNull();
  expect(run).toHaveBeenCalledTimes(2);
  expect(await read({ ...config, installationId: '00000000-0000-4000-8000-000000000002' })).toBeNull();
  expect(run).toHaveBeenCalledTimes(3);
});

it('uses the existing Windows loopback proxy only in the quota child and preserves the bypass rules', async () => {
  const env = { no_proxy: 'custom.example,.blocked.example', LOCALAPPDATA: local };
  const resolve = vi.fn(async () => ({ http: 'http://localhost:8080/', https: 'http://127.0.0.1:8080/',
    bypass: 'localhost;192.168.*;*.blocked.example;*.office.example;<local>' }));
  expect(await quotaProcessEnvironment(env, resolve)).toEqual({
    ...env, HTTP_PROXY: 'http://localhost:8080', HTTPS_PROXY: 'http://127.0.0.1:8080',
    no_proxy: 'custom.example,.blocked.example,localhost,192.168.0.0/16,.office.example',
  });
  expect(env).not.toHaveProperty('HTTPS_PROXY');
  const alreadyConfigured = { ...env, https_proxy: 'http://existing.example:8080' };
  expect(await quotaProcessEnvironment(alreadyConfigured, resolve)).toBe(alreadyConfigured);
  expect(resolve).toHaveBeenCalledTimes(1);
});

it('does not convert a non-loopback, credentialed, unsupported bypass policy or failed proxy lookup', async () => {
  const env = { LOCALAPPDATA: local };
  for (const bad of [
    { http: 'http://192.0.2.1:8080/', bypass: '' },
    { http: 'http://user:example@127.0.0.1:8080/', bypass: '' },
    { https: 'socks://localhost:8080/', bypass: '' },
    { https: 'http://127.0.0.1:8080/?unexpected', bypass: '' },
    { https: 'http://127.0.0.1:8080/', bypass: 'bad*wildcard.example' },
  ]) {
    expect(await quotaProcessEnvironment(env, async () => bad)).toBe(env);
  }
  expect(await quotaProcessEnvironment(env, async () => { throw Error('lookup failed'); })).toBe(env);
});

it('drops expired weekly and 5h windows from both official snapshots and local plugin caches', async () => {
  const expiredReset = new Date(now - 60_000).toISOString();
  const futureReset = new Date(now + 4 * 3600_000).toISOString();
  const futureWeeklyMs = now + 5 * 86400_000;

  expect(readQuotaSnapshot(fixture([
    { name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0.12, reset_time: expiredReset },
      { window: '5h', remaining_fraction: 0.95, reset_time: futureReset },
    ] },
  ]), now)).toEqual({
    observedAt: new Date(now).toISOString(),
    bars: [{ label: 'Gemini', minutes: 300, usedPercent: 5, resetsAt: Date.parse(futureReset) / 1000 }],
  });

  const root = await mkdtemp(path.join(tmpdir(), 'ag-quota-'));
  try {
    const ptDir = path.join(root, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
    const bridgeDir = path.join(root, 'bridge');
    await mkdir(ptDir, { recursive: true });
    await mkdir(path.join(bridgeDir, 'receipts'), { recursive: true });

    await writeFile(path.join(ptDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'user@example.com::gemini-weekly',
        lastAt: now - 10 * 3600_000,
        resetTimeMs: now - 3600_000, // expired 1h ago
        checkpoints: [{ atMs: now - 10 * 3600_000, fraction: 0.1239 }],
      },
      {
        id: 'user@example.com::3p-weekly',
        lastAt: now - 10 * 3600_000,
        resetTimeMs: futureWeeklyMs,
        checkpoints: [{ atMs: now - 11 * 3600_000, fraction: 0.6 }],
        curve: [{ atMs: now - 10 * 3600_000, fraction: 0.5 }],
      },
    ]));
    await writeFile(path.join(bridgeDir, 'receipts', 'models.json'), JSON.stringify({
      result: {
        models: [
          { id: 'gemini-4-neon-high', quota: { remainingFraction: 0.95, resetTime: futureReset } },
        ],
      },
    }));

    const localQuota = await readLocalQuota(root, bridgeDir, now);
    expect(localQuota).toEqual({
      observedAt: new Date(now).toISOString(),
      bars: [
        { label: 'Claude / GPT', minutes: 10080, usedPercent: 50, resetsAt: Math.floor(futureWeeklyMs / 1000) },
        { label: 'Gemini', minutes: 300, usedPercent: 5, resetsAt: Math.floor(Date.parse(futureReset) / 1000) },
      ],
    });

    // When a newer non-expired snapshot arrives in quota-snapshots.json, it supersedes stale samples.
    const refreshedWeeklyMs = now + 7 * 86400_000;
    await writeFile(path.join(ptDir, 'quota-snapshots.json'), JSON.stringify({
      'user@example.com': {
        email: 'user@example.com',
        observedAt: now - 30_000,
        groups: [{
          displayName: 'Gemini Models',
          buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.98, resetTimeMs: refreshedWeeklyMs }],
        }],
      },
    }));
    const refreshed = await readLocalQuota(root, bridgeDir, now);
    expect(refreshed?.bars).toContainEqual({
      label: 'Gemini', minutes: 10080, usedPercent: 2, resetsAt: Math.floor(refreshedWeeklyMs / 1000),
    });

    // An untouched 100% full 5h bucket reports resetTimeMs: null; keep it instead of dropping it.
    await writeFile(path.join(ptDir, 'quota-snapshots.json'), JSON.stringify({
      'user@example.com': {
        email: 'user@example.com',
        observedAt: now - 30_000,
        groups: [{
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTimeMs: refreshedWeeklyMs },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTimeMs: null, resetAt: null },
          ],
        }],
      },
    }));
    const fullBucket = await readLocalQuota(root, bridgeDir, now);
    expect(fullBucket?.bars).toContainEqual({
      label: 'Claude / GPT', minutes: 300, usedPercent: 0,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
