import { appendFile, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { conversationTitleText, readAntigravityHistory, type AntigravitySentMessage } from './history.js';

const chat = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const createdAt = '2026-12-02T07:14:50.000Z';
const fixtures: string[] = [];

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-history-'));
  fixtures.push(root);
  return root;
}

const logs = (root: string, id: string) => path.join(root, id, '.system_generated', 'logs');
const record = (step_index: number, type: string, source: string, content: string, status = 'DONE') =>
  ({ step_index, type, source, content, status, created_at: createdAt });
const user = (step: number, text: string) => record(step, 'USER_INPUT', 'USER_EXPLICIT', text);
const assistant = (step: number, text: string) => record(step, 'PLANNER_RESPONSE', 'MODEL', text);

async function transcript(root: string, id: string, ...rows: object[]) {
  const directory = logs(root, id);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'transcript.jsonl');
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n');
  return file;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test('prefers full user input, thinking and assistant content over truncated fields', async () => {
  const root = await fixture();
  const truncated = 'start<truncated 5629 bytes>end';
  await transcript(root, chat,
    { ...user(0, truncated), truncated_fields: ['content'] },
    { ...assistant(1, truncated), thinking: truncated, truncated_fields: ['content', 'thinking'] });
  const question = '问题'.repeat(3000);
  const thinking = '思考'.repeat(3000);
  const answer = '回答'.repeat(3000);
  const rows = [user(0, question), { ...assistant(1, answer), thinking }];
  await writeFile(path.join(logs(root, chat), 'transcript_full.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const page = await readAntigravityHistory(root, chat);
  expect(page.items.map(item => [item.kind, item.text])).toEqual([
    ['user', question], ['thinking', thinking], ['assistant', answer],
  ]);
});

test('keeps a compact transcript cursor on its original file when full history appears', async () => {
  const root = await fixture();
  await transcript(root, chat, user(0, 'compact'), assistant(1, 'latest'));
  const page = await readAntigravityHistory(root, chat, { limit: 1 });
  expect(page.items.map(item => item.text)).toEqual(['latest']);
  expect(JSON.parse(Buffer.from(page.nextCursor!.slice(4), 'base64url').toString())).not.toHaveProperty('full');
  await writeFile(path.join(logs(root, chat), 'transcript_full.jsonl'), JSON.stringify(user(0, 'full')));
  const older = await readAntigravityHistory(root, chat, { before: page.nextCursor! });
  expect(older.items.map(item => item.text)).toEqual(['compact']);
});

test('pages through full records across chunks without gaps or duplicates', async () => {
  const root = await fixture();
  await transcript(root, chat, user(0, 'compact'));
  const rows = Array.from({ length: 10 }, (_, i) => assistant(i, i + '界'.repeat(100000)));
  const full = path.join(logs(root, chat), 'transcript_full.jsonl');
  await writeFile(full, rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n');
  const seen: string[] = [];
  let before: string | null = null;
  do {
    const page = await readAntigravityHistory(root, chat, before ? { before } : {});
    expect(page.items).toHaveLength(Math.min(3, rows.length - seen.length));
    seen.unshift(...page.items.map(item => item.text));
    before = page.nextCursor;
    if (before) {
      expect(JSON.parse(Buffer.from(before.slice(4), 'base64url').toString()).full).toBe(true);
      expect(seen.length).toBeLessThan(rows.length);
    }
  } while (before);
  expect(seen).toEqual(rows.map(row => row.content));
});

test('projects finished visible messages and only includes the latest copy of an index', async () => {
  const root = await fixture();
  await transcript(root, chat,
    user(0, '已脱敏的测试问题'),
    assistant(1, '测试答复一'),
    record(2, 'SYSTEM_MESSAGE', 'SYSTEM', 'system-hidden'),
    record(3, 'USER_INPUT', 'SYSTEM_SDK', 'unverified-injection'),
    record(4, 'GENERIC', 'MODEL', 'command-output'),
    record(5, 'THINKING', 'MODEL', 'reasoning'),
    record(6, 'PLANNER_RESPONSE', 'MODEL', 'partial', 'RUNNING'),
    assistant(7, '旧版本'),
    assistant(7, '新版本'));
  const tail = await readAntigravityHistory(root, chat, { limit: 2 });
  expect(tail.items).toEqual([
    { id: 'step:1', kind: 'assistant', text: '测试答复一', createdAt },
    { id: 'step:7', kind: 'assistant', text: '新版本', createdAt },
  ]);
  expect(tail.nextCursor).toBeTruthy();
  expect(tail.firstUserText).toBeUndefined();
  const head = await readAntigravityHistory(root, chat, { before: tail.nextCursor! });
  expect(head).toEqual({
    items: [{ id: 'step:0', kind: 'user', text: '已脱敏的测试问题', createdAt }],
    firstUserText: '已脱敏的测试问题',
    nextCursor: null,
  });
  const all = await readAntigravityHistory(root, chat);
  expect(all.items.map(item => item.id)).toEqual(['step:0', 'step:1', 'step:7']);
  expect(all.firstUserText).toEqual('已脱敏的测试问题');
});

test('projects verified forwarded input from its original text, never the native system body', async () => {
  const root = await fixture();
  await transcript(root, chat,
    record(1, 'SYSTEM_MESSAGE', 'SYSTEM', 'system-hidden'),
    record(2, 'USER_INPUT', 'SYSTEM_SDK', 'wrapper-hidden'),
    record(3, 'SYSTEM_MESSAGE', 'SYSTEM', 'different-chat-hidden'),
    { ...assistant(4, 'finished'), created_at: null });
  const page = await readAntigravityHistory(root, chat, {
    confirmed: [
      { conversationId: chat, stepIndex: 1, text: '原手机发送内容' },
      { conversationId: chat, stepIndex: 2, text: '原手机引导内容' },
      { conversationId: other, stepIndex: 3, text: '别的会话' },
    ],
  });
  expect(page.items).toEqual([
    { id: 'step:1', text: '原手机发送内容', kind: 'user', createdAt },
    { id: 'step:2', text: '原手机引导内容', kind: 'user', createdAt },
    { id: 'step:4', text: 'finished', kind: 'assistant', createdAt: null },
  ]);
  expect(JSON.stringify(page)).not.toContain('hidden');
});

test('shows request bodies and short settings notes while hiding host metadata', async () => {
  const root = await fixture();
  await transcript(root, chat,
    user(0, '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Auto to Claude Sonnet 5.5 (Medium). Internal instructions.\n</USER_SETTINGS_CHANGE>'),
    user(1, '<USER_REQUEST>\r\n第一行\r\n第二行 <HTML>\r\n</USER_REQUEST>\r\n<ADDITIONAL_METADATA>private metadata</ADDITIONAL_METADATA>\r\n<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Auto to Gemini 3.6 Flash (Low). Internal details.</USER_SETTINGS_CHANGE>'),
    user(2, '<OTHER_INTERNAL_BLOCK>private note</OTHER_INTERNAL_BLOCK>'),
    user(3, '<USER_SETTINGS_CHANGE>The user changed setting `Auto Review`. Internal details.</USER_SETTINGS_CHANGE>'),
    user(4, '普通问题 <OTHER_INTERNAL_BLOCK/>'),
    user(5, '<USER_REQUEST>partial host record'),
    assistant(6, '完成'));
  const page = await readAntigravityHistory(root, chat);
  expect(page.items).toEqual([
    { id: 'step:0:settings', kind: 'systemNote', text: '模型切换为 Claude Sonnet 5.5 (Medium)', createdAt },
    { id: 'step:1', kind: 'user', text: '第一行\r\n第二行 <HTML>', createdAt },
    { id: 'step:1:settings', kind: 'systemNote', text: '模型切换为 Gemini 3.6 Flash (Low)', createdAt },
    { id: 'step:3:settings', kind: 'systemNote', text: '已更新会话设置', createdAt },
    { id: 'step:4', kind: 'user', text: '普通问题', createdAt },
    { id: 'step:6', kind: 'assistant', text: '完成', createdAt },
  ]);
  expect(page.firstUserText).toBe('第一行 第二行 <HTML>');
  const paged = [];
  let before: string | undefined;
  do {
    const older = await readAntigravityHistory(root, chat, { limit: 1, ...(before ? { before } : {}) });
    paged.unshift(...older.items);
    before = older.nextCursor ?? undefined;
  } while (before && paged.length <= page.items.length);
  expect(paged).toEqual(page.items);
  expect(conversationTitleText('<USER_REQUEST> hell…')).toBe('hell…');
  expect(conversationTitleText('<USER_SETTINGS_CHANGE>Internal details</USER_SETTINGS_CHANGE>')).toBe('');
});

const idleEnvelope = (text: string, timestamp = '2026-12-02T07:14:50Z') =>
  'Private host prefix\n<SYSTEM_MESSAGE>\n[Message] timestamp=' + timestamp
    + ' sender=system priority=MESSAGE_PRIORITY_HIGH content=' + text + '\n</SYSTEM_MESSAGE>';
const steerEnvelope = (text: string) =>
  '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPrivate host details';
const send = (mode: AntigravitySentMessage['mode'], text: string, id: number): AntigravitySentMessage => ({
  mode, text, opId: '30000000-0000-4000-8000-00000000000' + id,
  createdAt: '2026-12-02T07:14:50.253Z', expiresAt: '2026-12-02T07:15:10.000Z',
});

test('matches exact idle and steering envelopes in the corresponding sent windows without returning host metadata', async () => {
  const root = await fixture();
  await transcript(root, chat,
    record(1, 'SYSTEM_MESSAGE', 'SYSTEM', idleEnvelope('原会话消息')),
    record(2, 'USER_INPUT', 'SYSTEM_SDK', steerEnvelope('只答橙子')),
    record(3, 'SYSTEM_MESSAGE', 'SYSTEM', idleEnvelope('来自其他来源的消息')),
    assistant(4, '橙子'));
  const sent = [send('idle', '原会话消息', 1), send('steer', '只答橙子', 2)];
  const page = await readAntigravityHistory(root, chat, { sent });
  expect(page.items).toEqual([
    { id: 'step:1', kind: 'user', text: '原会话消息', createdAt },
    { id: 'step:2', kind: 'user', text: '只答橙子', createdAt },
    { id: 'step:4', kind: 'assistant', text: '橙子', createdAt },
  ]);
  expect(page.matchedOpIds).toEqual(sent.map(message => message.opId));
  const recent = await readAntigravityHistory(root, chat, { sent, limit: 1 });
  expect(recent.matchedOpIds).toBeUndefined();
  const older = await readAntigravityHistory(root, chat, { sent, before: recent.nextCursor! });
  expect(older.matchedOpIds).toEqual(sent.map(message => message.opId));
  expect(JSON.stringify(page)).not.toMatch(/SYSTEM_MESSAGE|USER_REQUEST|Private host/);
});

test('keeps mismatched, expired and ambiguously matched native system rows private', async () => {
  const root = await fixture();
  await transcript(root, chat,
    record(1, 'SYSTEM_MESSAGE', 'SYSTEM', idleEnvelope('过期', '2026-12-02T07:15:11Z')),
    record(2, 'SYSTEM_MESSAGE', 'SYSTEM', idleEnvelope('相同内容')),
    record(3, 'USER_INPUT', 'SYSTEM_SDK', steerEnvelope('会话内消息') + '\n'),
    record(4, 'SYSTEM_MESSAGE', 'SYSTEM', idleEnvelope('未完成') + '\nadditional unknown framing'),
    { ...record(5, 'USER_INPUT', 'SYSTEM_SDK', steerEnvelope('回溯不到该发送')), created_at: '2026-12-02T07:14:49.999Z' },
    record(6, 'USER_INPUT', 'SYSTEM_SDK', steerEnvelope('相似的消息 附带额外内容')),
    assistant(7, '完成'));
  const page = await readAntigravityHistory(root, chat, { sent: [
    send('idle', '过期', 1), send('idle', '相同内容', 2), send('idle', '相同内容', 3),
    send('idle', '会话内消息', 4), send('idle', '未完成', 5),
    send('steer', '回溯不到该发送', 6), send('steer', '相似的消息', 7),
  ] });
  expect(page.items.map(item => item.id)).toEqual(['step:7']);
  expect(page.matchedOpIds).toBeUndefined();
  expect(JSON.stringify(page)).not.toMatch(/SYSTEM_MESSAGE|USER_REQUEST|Private host/);
});

test('continues across live append and rejects a cursor from another or rewritten transcript', async () => {
  const root = await fixture();
  const file = await transcript(root, chat, user(0, 'old'), assistant(1, 'new'));
  await transcript(root, other, user(0, 'different'));
  const page = await readAntigravityHistory(root, chat, { limit: 1 });
  const before = page.nextCursor!;
  await appendFile(file, JSON.stringify(assistant(2, 'appended')) + '\n');
  const older = await readAntigravityHistory(root, chat, { before });
  expect(older.items.map(item => item.text)).toEqual(['old']);
  expect(older.nextCursor).toBeNull();
  await expect(readAntigravityHistory(root, other, { before })).rejects.toMatchObject({ code: 'invalid_cursor' });
  await expect(readAntigravityHistory(root, chat, { before: '%2f' })).rejects.toMatchObject({ code: 'invalid_cursor' });
  await transcript(root, chat, user(0, 'rewritten content'), assistant(1, 'new'));
  await expect(readAntigravityHistory(root, chat, { before })).rejects.toMatchObject({ code: 'invalid_cursor' });
});

test('bounds the amount of transcript read while continuing past an oversized native line', async () => {
  const root = await fixture();
  await transcript(root, chat, user(0, 'old'),
    record(1, 'GENERIC', 'MODEL', 'X'.repeat(17 * 1024 * 1024)),
    assistant(2, 'recent'));
  const seen: string[] = [];
  const cursors = new Set<string>();
  let before: string | undefined;
  do {
    const page = await readAntigravityHistory(root, chat, before ? { before } : {});
    seen.unshift(...page.items.map(row => row.text));
    before = page.nextCursor ?? undefined;
    if (before) {
      expect(cursors.has(before)).toBe(false);
      cursors.add(before);
      expect(cursors.size).toBeLessThanOrEqual(5);
    }
  } while (before);
  expect(seen).toEqual(['old', 'recent']);
});

test('returns an empty history when the authorized transcript has not been materialized', async () => {
  const root = await fixture();
  await expect(readAntigravityHistory(root, chat)).resolves.toEqual({ items: [], nextCursor: null });
  await transcript(root, chat);
  await expect(readAntigravityHistory(root, chat)).resolves.toEqual({ items: [], nextCursor: null });
  await writeFile(path.join(logs(root, chat), 'transcript.jsonl'), '');
  await expect(readAntigravityHistory(root, chat)).resolves.toEqual({ items: [], nextCursor: null });
  await expect(readAntigravityHistory(root, '../private')).rejects.toMatchObject({ code: 'invalid_conversation' });
});

test('rejects redirected directories and a hard-linked transcript without revealing its contents', async () => {
  const root = await fixture();
  const outside = await fixture();
  const source = await transcript(outside, chat, user(0, 'outside'));
  await symlink(path.join(outside, chat), path.join(root, chat), 'junction');
  await expect(readAntigravityHistory(root, chat)).rejects.toMatchObject({ code: 'history_unavailable' });
  await mkdir(logs(root, other), { recursive: true });
  await link(source, path.join(logs(root, other), 'transcript.jsonl'));
  await expect(readAntigravityHistory(root, other)).rejects.toMatchObject({ code: 'history_unavailable' });
});

test('projects thinking and tool_calls alongside assistant content from planner responses', async () => {
  const root = await fixture();
  await transcript(root, chat,
    user(0, 'check status'),
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-12-22T12:00:00.000Z',
      thinking: 'Inspecting logs before replying.',
      tool_calls: [{ name: 'run_command', args: { toolSummary: 'Check server status', CommandLine: 'uptime' } }],
      content: 'Server is healthy.',
    },
  );
  const page = await readAntigravityHistory(root, chat);
  expect(page.items).toEqual([
    { id: 'step:0', kind: 'user', text: 'check status', createdAt },
    { id: 'step:1:thinking', kind: 'thinking', text: 'Inspecting logs before replying.', createdAt: '2026-12-22T12:00:00.000Z' },
    {
      id: 'step:1:tool:0',
      kind: 'activity',
      label: 'run_command',
      text: 'Check server status',
      detailText: JSON.stringify({ toolSummary: 'Check server status', CommandLine: 'uptime' }, null, 2),
      createdAt: '2026-12-22T12:00:00.000Z',
    },
    { id: 'step:1', kind: 'assistant', text: 'Server is healthy.', createdAt: '2026-12-22T12:00:00.000Z' },
  ]);
});

test('keeps the final planner answer when tool details exceed a page', async () => {
  const root = await fixture();
  await transcript(root, chat, { ...assistant(1, '最终答复'), thinking: '思考',
    tool_calls: Array.from({ length: 80 }, () => ({ name: 'tool', args: { input: 'x'.repeat(20000) } })) });
  const page = await readAntigravityHistory(root, chat);
  expect(page.items.at(-1)?.text).toBe('最终答复');
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
});

test.each(['USER_EXPLICIT', 'SYSTEM_SDK'])('native idle user request matches the receipt once for %s', async source => {
  const root = await fixture();
  await transcript(root, chat, record(1, 'USER_INPUT', source, '<USER_REQUEST>\nhello\n</USER_REQUEST>'));
  const page = await readAntigravityHistory(root, chat, { sent: [
    { mode: 'idle', opId: other, text: 'hello', createdAt, expiresAt: createdAt },
  ] });
  expect(page.matchedOpIds).toEqual([other]);
  expect(page.items).toMatchObject([{ kind: 'user', text: 'hello' }]);
});
