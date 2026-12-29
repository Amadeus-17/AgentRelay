import { expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLocalQuota } from './antigravity/quota.js';
import { readClaudeQuota } from './claude/quota.js';

it('uses the latest account and fills expired or absent 5h from the latest model receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ag-quota-'));
  try {
    const dir = join(root, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
    await mkdir(dir, { recursive: true });
    const sample = (id: string, lastAt: number, fraction: number, resetTimeMs = 90000) =>
      ({ id, lastAt, resetTimeMs, checkpoints: [{ fraction: 1 }, { fraction }] });
    await writeFile(join(dir, 'quota-samples.json'), JSON.stringify({ samples: [
      sample('old:3p-5h', 9, 0), sample('new:gemini-5h', 10, 0, 10000),
      sample('new:gemini-weekly', 7, 0), sample('new:gemini-weekly', 8, 0.6734), sample('new:3p-weekly', 6, 0.2),
    ] }));
    const receipts = join(root, 'receipts');
    await mkdir(receipts);
    const receipt = (remainingFraction: number) => JSON.stringify({ result: { models: ['gemini-x', 'claude-y'].map(id =>
      ({ id, quota: { remainingFraction, resetTime: new Date(50000).toISOString() } })) } });
    await writeFile(join(receipts, 'a.json'), receipt(0));
    await utimes(join(receipts, 'a.json'), 1, 1);
    await writeFile(join(receipts, 'b.json'), receipt(0.72));
    await writeFile(join(receipts, 'c.json'), '{}');
    expect((await readLocalQuota(root, root, 10000))?.bars).toEqual([
      { label: 'Gemini', minutes: 10080, usedPercent: 32.66, resetsAt: 90 },
      { label: 'Claude / GPT', minutes: 10080, usedPercent: 80, resetsAt: 90 },
      { label: 'Gemini', minutes: 300, usedPercent: 28, resetsAt: 50 },
      { label: 'Claude / GPT', minutes: 300, usedPercent: 28, resetsAt: 50 },
    ]);
  } finally { await rm(root, { recursive: true }); }
});

it('projects only the newest valid Claude sample and tolerates malformed history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plan-quota-'));
  try {
    const file = join(root, 'plan-usage-history.json');
    await writeFile(file, JSON.stringify({ version: 2, samples: [
      { t: 5000, org: 'a', u: { fh: 0, sd: 42.5 } }, { t: 3000, org: 'b', u: { fh: 100, sd: 1 } },
      { t: 6000, org: 'a', u: { fh: 101, sd: 1 } },
    ] }));
    expect(await readClaudeQuota({ file })).toEqual({ observedAt: new Date(5000).toISOString(), bars: [
      { label: '5 小时', minutes: 300, usedPercent: 0 }, { label: '每周', minutes: 10080, usedPercent: 42.5 },
    ] });
    await writeFile(file, JSON.stringify({ version: 2, samples: [
      { t: 7000, org: 'a', u: { sd: 12 } },
    ] }));
    expect(await readClaudeQuota({ file })).toEqual({ observedAt: new Date(7000).toISOString(), bars: [
      { label: '每周', minutes: 10080, usedPercent: 12 },
    ] });
    await writeFile(file, '{');
    expect(await readClaudeQuota({ file })).toBeNull();
  } finally { await rm(root, { recursive: true }); }
});
