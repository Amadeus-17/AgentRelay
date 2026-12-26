import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readAntigravityConversationTitle } from './titles.js';

const chat = '20000000-0000-4000-8000-000000000001';
const roots: string[] = [];

function row(index: number, content: string, overrides: Record<string, unknown> = {}) {
  return { step_index: index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content, ...overrides };
}

async function transcript(lines: unknown[]) {
  const root = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-titles-'));
  roots.push(root);
  const dir = path.join(root, chat, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'transcript.jsonl'), lines.map(line => JSON.stringify(line)).join('\r\n'));
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test('finds the first visible desktop user prompt in a long transcript without reading its tail', async () => {
  const root = await transcript([
    row(0, '非用户内容', { type: 'SYSTEM_MESSAGE', source: 'SYSTEM' }),
    row(1, '<USER_SETTINGS_CHANGE>内部模型设置</USER_SETTINGS_CHANGE>'),
    row(2, '不完整记录', { status: 'RUNNING' }),
    row(3, '<USER_REQUEST>第一条问题</USER_REQUEST>\n<ADDITIONAL_METADATA>内部字段</ADDITIONAL_METADATA>'),
    ...Array.from({ length: 100 }, (_, index) => row(4 + index, '后来追问' + index)),
  ]);
  expect(await readAntigravityConversationTitle(root, chat)).toBe('第一条问题');
});

test('keeps the title scan bounded and ignores unconfirmed system-sourced text', async () => {
  const root = await transcript([
    row(0, '<USER_REQUEST>不可信</USER_REQUEST>', { source: 'SYSTEM_SDK' }),
    ...Array.from({ length: 127 }, (_, index) => row(1 + index, '', { source: 'MODEL' })),
    row(128, '超出扫描范围的文字'),
  ]);
  expect(await readAntigravityConversationTitle(root, chat)).toBeUndefined();
});
