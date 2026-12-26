import { appendFile, link, mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { ClaudeProject } from '../../../shared/claude.js';
import { projectClaudeRecord, readClaudeHistory, scanClaudeHistory } from './history.js';
import { type DesktopText, desktopTextFrame } from './desktop-inbox.js';

const roots: string[] = [];
const id = '10000000-0000-4000-8000-000000000001';
const otherId = '10000000-0000-4000-8000-000000000002';
const time = '2026-12-03T12:00:00.000Z';

async function fixture(nativeFolder = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'agentrelay-claude-history-'));
  roots.push(root);
  const home = path.join(root, 'claude');
  const cwd = path.join(root, 'project');
  const folder = path.join(home, 'projects', nativeFolder ? cwd.replace(/[^a-zA-Z0-9]/g, '-') : '-synthetic-project');
  await mkdir(folder, { recursive: true });
  await mkdir(cwd);
  const project: ClaudeProject = { id: 'project-test', name: 'Synthetic project', cwd };
  const file = path.join(folder, id + '.jsonl');
  const row = (uuid: string, parentUuid: string | null, type: string, content: unknown, extra = {}) => ({
    uuid, parentUuid, sessionId: id, cwd, type, timestamp: time,
    message: { role: type, content }, ...extra,
  });
  const write = async (...rows: object[]) => writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const session = async () => (await scanClaudeHistory(home, [project]))[0]!;
  return { root, home, cwd, project, folder, file, row, write, session };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test('shows desktop progress and a human follow-up while the turn is still running, then keeps the final text', async () => {
  const f = await fixture();
  const native = { entrypoint: 'claude-desktop' };
  const tool = (name: string, id: string, input: object) => ({ type: 'tool_use', name: 'mcp__ccd_turn__' + name, id, input });
  const plan = f.row('a', 'u', 'assistant', [tool('update_plan', 'plan1', { scope: 'continuation',
    intro: '先查看已有结果。', items: [{ content: '只属于详情', status: 'in_progress' }] })], native);
  await f.write(f.row('u', null, 'user', '进展如何？', native), plan);
  const session = await f.session();
  const head = () => readClaudeHistory(session, { limit: 60, toolView: 'summary' });
  const first = await head();
  expect(first.items.map(m => m.kind)).toEqual(['user', 'assistant', 'tool']);
  expect(first.items[1]).toMatchObject({ id: 'desktop-plan:plan1', text: '先查看已有结果。' });
  expect(first.items[2]?.detailCursor).toBeTruthy();
  expect(JSON.stringify(first)).not.toContain('只属于详情');
  const extra = f.row('extra', 'r', 'attachment', undefined, { ...native, renderedRole: 'system',
    rendered: [{ content: 'hidden wrapper' }], attachment: { type: 'queued_command', commandMode: 'prompt',
      humanTurn: true, prompt: '也看一下第二组。', origin: { kind: 'human' } } });
  const append = (...records: object[]) => appendFile(f.file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  await append(f.row('r', 'a', 'user', [{ type: 'tool_result', tool_use_id: 'plan1', content: 'ok' }], native),
    { type: 'queue-operation', operation: 'enqueue', sessionId: id, content: '也看一下第二组。' }, extra);
  const mid = await head();
  expect(mid.items.at(-1)).toMatchObject({ id: 'extra:text:0', kind: 'user', text: '也看一下第二组。' });
  expect(JSON.stringify(mid)).not.toContain('hidden wrapper');
  await append(f.row('next', 'extra', 'assistant', [tool('update_plan', 'step', { advance: true })], native),
    f.row('wrap', 'next', 'assistant', [tool('wrap_up', 'finish', { recap: '两组均已完成。',
      ask: '还要继续吗？', actions: [{ label: '继续', internal: 'hidden action' }, { label: '暂停' }] })], native));
  const wrap = (await head()).items.filter(m => m.kind === 'assistant');
  expect(wrap.map(m => m.text)).toEqual(['先查看已有结果。', '两组均已完成。\n\n还要继续吗？（继续 / 暂停）']);
  await append(f.row('end', 'wrap', 'assistant', '完整结论', native));
  const final = await head();
  expect(final.items.at(-1)?.text).toBe('完整结论');
  expect(final.items.map(m => m.id)).toEqual([...new Set(final.items.map(m => m.id))]);
  const detail = await readClaudeHistory(session, { before: first.items[2]!.detailCursor!, limit: 1, toolView: 'detail' });
  expect(detail.items[0]?.id).toBe('tool:plan1');
  expect(detail.items[0]?.detailText).toContain('只属于详情');
  const collected: string[] = [];
  let before: string | undefined;
  do {
    const page = await readClaudeHistory(session, { limit: 2, ...(before ? { before } : {}), toolView: 'summary' });
    collected.unshift(...page.items.map(m => m.id));
    before = page.nextCursor ?? undefined;
  } while (before);
  expect(collected).toEqual(final.items.map(m => m.id));
});

test('never promotes notifications, foreign peers, hidden content or unrelated tool fields to desktop prose', async () => {
  const f = await fixture();
  const native = { entrypoint: 'claude-desktop' };
  const action = { type: 'tool_use', id: 'step', name: 'mcp__ccd_turn__update_plan', input: { intro: 'visible' } };
  const prose = (row: Record<string, unknown>) => projectClaudeRecord(row).filter(m => m.kind === 'assistant');
  const base = f.row('a', 'u', 'assistant', [action], native);
  for (const patch of [{ entrypoint: 'cli' }, { isSidechain: true }, { isMeta: true }, { agent_id: 'other' },
    { isVisibleInTranscriptOnly: true }, { isCompactSummary: true }]) expect(prose({ ...base, ...patch })).toEqual([]);
  for (const block of [{ ...action, name: 'other' }, { ...action, input: { advance: true } },
    { ...action, input: { private: 'hidden' } }, { type: 'thinking', thinking: 'hidden' }]) {
    expect(prose(f.row('b', 'u', 'assistant', [block], native))).toEqual([]);
  }
  expect(prose(f.row('c', 'u', 'assistant', [{ type: 'text', text: 'visible' }, action], native))).toHaveLength(1);
  const queued = { type: 'queued_command', commandMode: 'prompt', humanTurn: true, origin: { kind: 'human' }, prompt: 'hidden' };
  const patches = [{ type: 'hook_additional_context' }, { commandMode: 'task-notification' },
    { origin: { kind: 'peer' } }, { humanTurn: false }, { isMeta: true }, { origin: { kind: 'task-notification' } }];
  await f.write(f.row('u', null, 'user', 'visible'), ...patches.map((patch, i) =>
    f.row('item' + i, i === 0 ? 'u' : 'item' + (i - 1), 'attachment', undefined, { ...native, attachment: { ...queued, ...patch } })),
    f.row('z', 'item5', 'assistant', 'done'));
  expect((await readClaudeHistory(await f.session())).items.map(m => m.text)).toEqual(['visible', 'done']);
});

test('shows a verified in-turn Desktop append once, excluding queue records, unrelated peers and metadata', async () => {
  const f = await fixture();
  const sent: DesktopText = { sessionId: id, messageId: otherId, sender: 'AgentRelay',
    text: '补充检查\n/private/test.png', caption: '［图片 × 1］ 补充检查' };
  const seed = f.row('first', null, 'user', 'original');
  const queue = { type: 'queue-operation', operation: 'enqueue', sessionId: id, content: sent.text };
  const origin = { kind: 'peer', from: sent.sender, msg_id: otherId };
  const attachment = { type: 'queued_command', commandMode: 'prompt', isMeta: true, prompt: sent.text, origin };
  const echo = f.row('note', 'first', 'attachment', undefined, { entrypoint: 'claude-desktop',
    renderedRole: 'system', attachment, isSidechain: false });
  await f.write(seed, queue, echo);
  const session = await f.session();
  const read = async (...local: DesktopText[]) => (await readClaudeHistory(session, {}, local)).items.map(i => i.text);
  expect(await read()).toEqual(['original']);
  expect(await read(sent)).toEqual(['original', sent.caption]);
  const answer = f.row('answer', 'note', 'assistant', 'done');
  await f.write(seed, queue, echo, answer);
  expect(await read(sent)).toEqual(['original', sent.caption, 'done']);
  for (const change of [{ type: 'other' }, { prompt: 'wrong' }, { commandMode: 'bash' }, { isMeta: false },
    { origin: { ...origin, from: 'someone' } }, { origin: { ...origin, msg_id: id } }]) {
    await f.write(seed, queue, { ...echo, attachment: { ...attachment, ...change } }, answer);
    expect(await read(sent)).toEqual(['original', 'done']);
  }
});

test('shows only local Desktop echoes on the active branch and isolates history snapshots', async () => {
  const f = await fixture();
  const sent: DesktopText = { sessionId: id, messageId: otherId, sender: 'AgentRelay-Test', text: '继续\n第二行' };
  const frame = desktopTextFrame(sent);
  expect(frame).toMatchObject({ session_id: id, msg_id: otherId, msgV: 1, priority: 'next', from: sent.sender,
    message: { role: 'user', content: sent.text } });
  expect(() => desktopTextFrame({ ...sent, messageId: '../x' })).toThrow();
  expect(() => desktopTextFrame({ ...sent, text: '  ' })).toThrow();
  const seed = f.row('start', null, 'user', [{ type: 'text', text: '<system-reminder>hidden</system-reminder>\n' },
    { type: 'text', text: 'start' }], { entrypoint: 'claude-desktop', promptSource: 'sdk' });
  const body = `Another Claude session sent a message:\n${sent.text}\n\nThis came from another Claude session — hidden`;
  const peer = f.row('incoming', 'start', 'user', body, { isMeta: true, entrypoint: 'claude-desktop',
    turnOrigin: 'peer', promptSource: 'system', origin: { kind: 'peer', from: sent.sender, msg_id: sent.messageId } });
  const answer = f.row('answer', 'incoming', 'assistant', 'ok');
  await f.write(seed, peer, answer);
  const session = await f.session();
  expect(session.title).toBe('start');
  expect(projectClaudeRecord(peer)).toEqual([]);
  const read = async (...local: DesktopText[]) => (await readClaudeHistory(session, {}, local)).items.map(i => i.text);
  expect(await read()).toEqual(['start', 'ok']);
  expect(await read(sent)).toEqual(['start', sent.text, 'ok']);
  expect(await read()).toEqual(['start', 'ok']);
  for (const other of [{ ...sent, messageId: id }, { ...sent, sessionId: otherId },
    { ...sent, sender: 'AgentRelay' as const }, { ...sent, text: '继续' }]) {
    expect(await read(other)).toEqual(['start', 'ok']);
  }
  const page = await readClaudeHistory(session, { limit: 1 }, [sent]);
  const before = page.nextCursor!;
  expect((await readClaudeHistory(session, { before, limit: 1 }, [sent])).items[0]?.text).toBe(sent.text);
  await expect(readClaudeHistory(session, { before })).rejects.toMatchObject({ code: 'invalid_cursor' });
  await f.write(seed, peer, answer, f.row('fork', 'start', 'assistant', 'different branch'));
  expect(await read(sent)).toEqual(['start', 'different branch']);
  await f.write(seed, { ...peer, isSidechain: true }, answer);
  expect(await read(sent)).toEqual(['start', 'ok']);
  await f.write(seed, peer);
  expect(await read(sent)).toEqual(['start', sent.text]);
});

test('lists only configured real project roots and ignores subagents and ambiguous duplicate sessions', async () => {
  const f = await fixture();
  await f.write(f.row('u1', null, 'user', 'First prompt'),
    { type: 'custom-title', sessionId: id, customTitle: '自定义会话名称' },
    f.row('a1', 'u1', 'assistant', [{ type: 'text', text: 'Answer' }],
      { message: { id: 'response-1', model: 'synthetic-model', content: [{ type: 'text', text: 'Answer' }] } }));
  await mkdir(path.join(f.folder, id, 'subagents'), { recursive: true });
  await writeFile(path.join(f.folder, id, 'subagents', 'agent-test.jsonl'), JSON.stringify(f.row('sub', null, 'user', 'hidden')) + '\n');
  const unconfigured = path.join(f.root, 'unconfigured');
  await mkdir(unconfigured);
  await writeFile(path.join(f.folder, otherId + '.jsonl'), JSON.stringify({ ...f.row('outside', null, 'user', 'private'),
    sessionId: otherId, cwd: unconfigured }) + '\n');
  const listed = await scanClaudeHistory(f.home, [f.project]);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ id, title: '自定义会话名称', model: 'synthetic-model', project: f.project });
  expect(await scanClaudeHistory(f.home, [])).toEqual([]);
  const duplicate = path.join(f.home, 'projects', '-copy');
  await mkdir(duplicate);
  await writeFile(path.join(duplicate, id + '.jsonl'), JSON.stringify(f.row('u2', null, 'user', 'duplicate')) + '\n');
  expect(await scanClaudeHistory(f.home, [f.project])).toEqual([]);
});

test('follows the active parentUuid chain and hides abandoned branches, metadata and reasoning', async () => {
  const f = await fixture();
  await f.write(
    f.row('u1', null, 'user', 'Original question'),
    f.row('a1', 'u1', 'assistant', [{ type: 'thinking', thinking: 'private-reasoning' }, { type: 'text', text: 'First answer' }]),
    f.row('old-u2', 'a1', 'user', 'Discarded question'),
    f.row('old-a2', 'old-u2', 'assistant', 'Discarded answer'),
    f.row('u2', 'a1', 'user', 'New question'),
    f.row('a2', 'u2', 'assistant', 'Current answer'),
    f.row('meta', 'a2', 'user', 'Private system context', { isMeta: true }),
    f.row('child', 'a1', 'assistant', 'Private subagent answer', { isSidechain: true }),
  );
  const page = await readClaudeHistory(await f.session());
  expect(page.items.map(row => row.text)).toEqual(['Original question', 'First answer', 'New question', 'Current answer']);
  expect(JSON.stringify(page)).not.toMatch(/Discarded|private-reasoning|Private/);
  expect(page.nextCursor).toBeNull();
});

test('preserves parallel tool calls/results and uses identical IDs for live and persisted frames', async () => {
  const f = await fixture();
  const a1 = f.row('a1', 'u1', 'assistant', [], { message: { id: 'response-a', content: [
    { type: 'tool_use', id: 'tool-x', name: 'Read', input: { file_path: 'a.ts' } },
  ] } });
  const a2 = f.row('a2', 'a1', 'assistant', [], { message: { id: 'response-a', content: [
    { type: 'tool_use', id: 'tool-y', name: 'Read', input: { file_path: 'b.ts' } },
  ] } });
  await f.write(f.row('u1', null, 'user', 'Review'), a1, a2,
    f.row('r1', 'a1', 'user', [{ type: 'tool_result', tool_use_id: 'tool-x', content: 'first source' }]),
    f.row('r2', 'a2', 'user', [{ type: 'tool_result', tool_use_id: 'tool-y', content: [{ type: 'text', text: 'second source' }] }]),
    f.row('a3', 'r2', 'assistant', 'Finished'));
  const page = await readClaudeHistory(await f.session());
  expect(page.items.map(row => row.id)).toEqual(['u1:text:0', 'tool:tool-x', 'tool:tool-y',
    'tool-result:tool-x', 'tool-result:tool-y', 'a3:text:0']);
  expect(page.items.find(row => row.id === 'tool:tool-x')).toEqual(projectClaudeRecord(a1)[0]);
  expect(page.items.find(row => row.id === 'tool-result:tool-y')?.detailText).toBe('second source');
});

test('pages a stable snapshot across appends and rejects foreign or rewritten cursors', async () => {
  const f = await fixture();
  await f.write(f.row('u1', null, 'user', 'old'), f.row('a1', 'u1', 'assistant', 'recent'));
  const session = await f.session();
  const newest = await readClaudeHistory(session, { limit: 1 });
  expect(newest.items.map(row => row.text)).toEqual(['recent']);
  expect(newest.nextCursor).toBeTruthy();
  await appendFile(f.file, JSON.stringify(f.row('a2', 'a1', 'assistant', 'live append')) + '\n');
  const older = await readClaudeHistory(session, { before: newest.nextCursor! });
  expect(older.items.map(row => row.text)).toEqual(['old']);
  expect(older.nextCursor).toBeNull();
  await expect(readClaudeHistory({ ...session, id: otherId }, { before: newest.nextCursor! })).rejects.toMatchObject({ code: 'invalid_cursor' });
  await expect(readClaudeHistory(session, { before: 'invalid' })).rejects.toMatchObject({ code: 'invalid_cursor' });
  await f.write(f.row('u1', null, 'user', 'NEW'), f.row('a1', 'u1', 'assistant', 'recent'));
  await expect(readClaudeHistory(session, { before: newest.nextCursor! })).rejects.toMatchObject({ code: 'invalid_cursor' });
});

test('a newer, independent root never absorbs the abandoned branch in an 80 MiB transcript', async () => {
  const f = await fixture();
  const handle = await open(f.file, 'w');
  try {
    await handle.write(JSON.stringify(f.row('old', null, 'user', 'old prompt')) + '\n', 0, 'utf8');
    const suffix = '\n' + [f.row('u1', null, 'user', 'recent compacted prompt'),
      f.row('a1', 'u1', 'assistant', 'recent answer')].map(row => JSON.stringify(row)).join('\n') + '\n';
    await handle.write(suffix, 80 * 1024 * 1024, 'utf8');
  } finally { await handle.close(); }
  const page = await readClaudeHistory(await f.session());
  expect(page.truncated).toBeUndefined();
  expect(page.nextCursor).toBeNull();
  expect(page.items.map(row => row.text)).toEqual(['recent compacted prompt', 'recent answer']);
});

test('follows the actual compacted branch through 64 MiB of intervening records without duplicates', async () => {
  const f = await fixture();
  await f.write(f.row('u', null, 'user', 'original'), f.row('good', 'u', 'assistant', 'keep'),
    f.row('fork', 'u', 'assistant', 'not on this branch'));
  const noise = JSON.stringify({ type: 'api-request-blob', data: 'x'.repeat(1024 * 1024 - 100) }) + '\n';
  for (let i = 0; i < 66; i++) await appendFile(f.file, noise);
  const rows = [f.row('cut', null, 'system', '', { subtype: 'compact_boundary', logicalParentUuid: 'good' }),
    f.row('hidden', 'cut', 'user', 'hidden summary', { isCompactSummary: true }),
    f.row('new', 'hidden', 'user', 'next'), f.row('tail', 'new', 'assistant', 'answer')];
  await appendFile(f.file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const session = await f.session();
  const head = await readClaudeHistory(session, { limit: 1 });
  expect(head.items[0]?.text).toBe('answer');
  expect(head.truncated).toBeUndefined();
  await appendFile(f.file, JSON.stringify(f.row('live', 'tail', 'assistant', 'live')) + '\n');
  expect((await readClaudeHistory(session, { limit: 2 })).items.map(r => r.text)).toEqual(['answer', 'live']);
  const older = await readClaudeHistory(session, { before: head.nextCursor! });
  expect(older.items.map(r => r.text)).toEqual(['original', 'keep', 'next']);
  expect(older.nextCursor).toBeNull();
  expect(older.truncated).toBeUndefined();
});

test('tool summaries can load a single scoped detail after a live append, without changing the next page', async () => {
  const f = await fixture();
  await f.write(f.row('a', null, 'user', 'prompt'), f.row('b', 'a', 'assistant', [
    { type: 'tool_use', id: 'read', name: 'Read', input: { path: 'sample.txt' } }]),
    f.row('c', 'b', 'user', [{ type: 'tool_result', tool_use_id: 'read', content: 'y'.repeat(40_000) }]));
  const session = await f.session();
  const page = await readClaudeHistory(session, { limit: 2, toolView: 'summary' });
  expect(page.items.map(r => r.id)).toEqual(['tool:read', 'tool-result:read']);
  expect(JSON.stringify(page)).not.toMatch(/sample.txt|yyyy/);
  const excerpt = page.items[1]!;
  expect(excerpt.detailCursor).toBeTruthy();
  await appendFile(f.file, JSON.stringify(f.row('d', 'c', 'assistant', 'new answer')) + '\n');
  const detail = await readClaudeHistory(session, { limit: 1, toolView: 'detail', before: excerpt.detailCursor! });
  expect(detail.items[0]).toMatchObject({ id: excerpt.id, detailVersion: excerpt.detailVersion, detailText: 'y'.repeat(40_000) });
  expect((await readClaudeHistory(session, { before: page.nextCursor! })).items.map(r => r.text)).toEqual(['prompt']);
});

test('an oversized attachment keeps its parent link and never leaks the binary body', async () => {
  const f = await fixture();
  await f.write(f.row('start', null, 'user', 'start'),
    f.row('big', 'start', 'attachment', undefined, { attachment: { data: 'z'.repeat(9 * 1024 * 1024) } }),
    f.row('end', 'big', 'assistant', 'done'));
  const page = await readClaudeHistory(await f.session());
  expect(page.items.map(item => item.text)).toEqual(['start', 'done']);
});

test('rejects symlink/hardlink redirects, missing provenance and post-scan project changes', async () => {
  const f = await fixture();
  await f.write(f.row('u1', null, 'user', 'Allowed'));
  const session = await f.session();
  const redirected = path.join(f.home, 'projects', '-redirect');
  await symlink(f.folder, redirected, 'junction');
  expect(await scanClaudeHistory(f.home, [f.project])).toHaveLength(1);
  const withoutProvenance = { ...session };
  delete withoutProvenance.transcriptRoot;
  await expect(readClaudeHistory(withoutProvenance)).rejects.toMatchObject({ code: 'history_unavailable' });
  const alias = path.join(f.root, 'hard-link');
  await link(f.file, alias);
  await expect(readClaudeHistory(session)).rejects.toMatchObject({ code: 'history_unavailable' });
  await rm(alias);
  const outside = path.join(f.root, 'outside');
  await mkdir(outside);
  await f.write(f.row('u1', null, 'user', 'Do not return this', { cwd: outside }));
  await expect(readClaudeHistory(session)).rejects.toMatchObject({ code: 'history_unavailable' });
});

test('hides compact text without following an arbitrary logical parent and bounds tool detail', async () => {
  const f = await fixture();
  await f.write(f.row('u1', null, 'user', 'Old full conversation'),
    { ...f.row('boundary', null, 'system', ''), logicalParentUuid: 'u1' },
    f.row('summary', 'boundary', 'user', 'Compacted context', { isCompactSummary: true }),
    f.row('a1', 'summary', 'assistant', [{ type: 'tool_use', id: 'large', name: 'Bash', input: { command: 'x'.repeat(40_000) } }]),
    f.row('a2', 'a1', 'assistant', [{ type: 'redacted_thinking', data: 'private' }, { type: 'text', text: 'Current answer' }]));
  const page = await readClaudeHistory(await f.session());
  expect(JSON.stringify(page)).not.toContain('Compacted context');
  expect(JSON.stringify(page)).not.toContain('Old full conversation');
  expect(page.items.find(row => row.kind === 'tool')?.detailText?.length).toBeLessThan(25_000);
  expect(JSON.stringify(page)).not.toContain('private');
});

test('links a real compact boundary to its own earlier tail across attachments and pages', async () => {
  const f = await fixture();
  const boundary = (name: string, previous: string) => f.row(name, null, 'system', '', {
    subtype: 'compact_boundary', logicalParentUuid: previous,
    compactMetadata: { preservedSegment: { tailUuid: previous } },
  });
  const marker = (name: string, previous: string) => f.row(name, previous, 'user', 'Hidden context', {
    isCompactSummary: true, isVisibleInTranscriptOnly: true, turnOrigin: 'human', supersedes: ['u'],
  });
  await f.write(f.row('u', null, 'user', 'Real prompt'), f.row('a', 'u', 'assistant', 'Answer'),
    f.row('other', 'u', 'assistant', 'Abandoned response'), boundary('b', 'a'),
    f.row('att', 'b', 'attachment', ''), marker('m', 'att'),
    f.row('u2', 'm', 'user', 'Second prompt'), boundary('b2', 'u2'), marker('m2', 'b2'),
    f.row('notify', 'm2', 'user', 'Internal notification', { origin: { kind: 'task-notification' } }),
    f.row('last', 'notify', 'assistant', 'Latest answer'));
  const session = await f.session();
  const recent = await readClaudeHistory(session, { limit: 2 });
  expect(recent.items.map(m => m.text)).toEqual(['Second prompt', 'Latest answer']);
  const prior = await readClaudeHistory(session, { before: recent.nextCursor!, limit: 2 });
  expect(prior.items.map(m => m.text)).toEqual(['Real prompt', 'Answer']);
  expect(prior.nextCursor).toBeNull();
});

test('a mismatched compaction tail cannot splice another branch into the active chat', async () => {
  const f = await fixture();
  await f.write(f.row('secret', null, 'user', 'Not on this branch'),
    f.row('b', null, 'system', '', { subtype: 'compact_boundary', logicalParentUuid: 'secret',
      compactMetadata: { preservedSegment: { tailUuid: 'unrelated' } } }),
    f.row('hidden', 'b', 'user', 'Injected summary', { isCompactSummary: true }),
    f.row('normal', 'hidden', 'user', 'This session is being continued from a previous conversation'));
  const page = await readClaudeHistory(await f.session());
  expect(page.items.map(m => m.id)).toEqual(['normal:text:0']);
  expect(projectClaudeRecord(f.row('summary', 'b', 'user', 'Hidden', { isVisibleInTranscriptOnly: true }))).toEqual([]);
});

test('refreshes cached metadata after native edits and does not reuse another project authorization', async () => {
  const f = await fixture();
  await f.write(f.row('u1', null, 'user', 'Original title'));
  expect((await f.session()).title).toBe('Original title');
  expect((await f.session()).title).toBe('Original title');
  await appendFile(f.file, JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: 'Updated native title' }) + '\n');
  expect((await f.session()).title).toBe('Updated native title');
  const elsewhere = path.join(f.root, 'elsewhere');
  await mkdir(elsewhere);
  expect(await scanClaudeHistory(f.home, [{ ...f.project, cwd: elsewhere }])).toEqual([]);
  expect((await f.session()).title).toBe('Updated native title');
});

test('Desktop stays anchored to the recorded project when a tool finishes in a nested or removed directory', async () => {
  const f = await fixture(true);
  const scope = { privateDirectory: path.join(f.root, 'private') };
  const child = path.join(f.cwd, 'layout', 'config');
  await mkdir(child, { recursive: true });
  await f.write(f.row('u', null, 'user', 'start', { entrypoint: 'claude-desktop' }));
  const [start] = await scanClaudeHistory(f.home, [], scope);
  expect(start?.project.cwd).toBe(f.cwd);
  await appendFile(f.file, JSON.stringify(f.row('a', 'u', 'assistant', 'result', { cwd: child })) + '\n');
  const [nested] = await scanClaudeHistory(f.home, [], scope);
  expect(nested?.project).toEqual(start!.project);
  expect((await readClaudeHistory(nested!)).items.map(row => row.text)).toEqual(['start', 'result']);
  await appendFile(f.file, JSON.stringify(f.row('b', 'a', 'assistant', 'done', { cwd: path.join(child, 'removed') })) + '\n');
  const [removed] = await scanClaudeHistory(f.home, [], scope);
  expect(removed?.project).toEqual(start!.project);
  expect((await readClaudeHistory(removed!)).items.at(-1)?.text).toBe('done');
});

test('two native sessions ending in the same directory retain separate project identities', async () => {
  const f = await fixture(true);
  const child = path.join(f.cwd, 'config');
  const nested = path.join(f.home, 'projects', child.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(child);
  await mkdir(nested);
  await f.write(f.row('u', null, 'user', 'project'), f.row('a', 'u', 'assistant', 'done', { cwd: child }));
  await writeFile(path.join(nested, otherId + '.jsonl'), JSON.stringify(f.row('u2', null, 'user', 'child',
    { cwd: child, sessionId: otherId })) + '\n');
  const results = await scanClaudeHistory(f.home, [], { privateDirectory: path.join(f.root, 'private') });
  expect(results.find(item => item.id === id)?.project.cwd).toBe(f.cwd);
  expect(results.find(item => item.id === otherId)?.project.cwd).toBe(child);
  expect(new Set(results.map(item => item.project.id)).size).toBe(2);
});

test('an actual move, similar path prefix or symlink out of the tree cannot be treated as a child', async () => {
  const f = await fixture(true);
  const scope = { privateDirectory: path.join(f.root, 'private') };
  const other = path.join(f.cwd + '-moved', 'config');
  const alias = path.join(f.cwd, 'config');
  await mkdir(other, { recursive: true });
  await symlink(other, alias, 'junction');
  for (const cwd of [other, alias]) {
    await f.write(f.row('u', null, 'user', 'start'), f.row('a', 'u', 'assistant', 'moved', { cwd }));
    const [session] = await scanClaudeHistory(f.home, [], scope);
    expect(session?.project.cwd).toBe(other);
    expect((await readClaudeHistory(session!)).items.at(-1)?.text).toBe('moved');
  }
});

test('a directory name alone or an unrelated session cannot promote a child to its parent', async () => {
  const f = await fixture(true);
  const scope = { privateDirectory: path.join(f.root, 'private') };
  const child = path.join(f.cwd, 'config');
  await mkdir(child);
  await f.write(f.row('other', null, 'user', 'stranger', { sessionId: otherId }),
    f.row('x', null, 'user', 'hidden', { isSidechain: true }),
    f.row('a', null, 'user', 'actual', { cwd: child }));
  const [session] = await scanClaudeHistory(f.home, [], scope);
  expect(session?.project.cwd).toBe(child);
  await f.write(f.row('u', null, 'user', 'start'), f.row('s', 'u', 'assistant', 'secret', { cwd: path.join(f.cwd, '.ssh') }));
  expect(await scanClaudeHistory(f.home, [], scope)).toEqual([]);
});

test('discovers a moved desktop session using its latest project and keeps its original history', async () => {
  const f = await fixture();
  const old = path.join(f.root, 'old-location');
  const privateDirectory = path.join(f.root, 'gateway-state');
  await f.write(f.row('u1', null, 'user', 'Original project', { cwd: old }),
    { type: 'summary', sessionId: id, summary: 'Native summary' },
    f.row('a1', 'u1', 'assistant', 'Same conversation after the move'));
  const [session] = await scanClaudeHistory(f.home, [], { privateDirectory });
  expect(session).toMatchObject({ id, title: 'Native summary', project: { cwd: f.cwd } });
  expect((await readClaudeHistory(session!)).items.map(item => item.text)).toEqual(['Original project', 'Same conversation after the move']);
  expect(await scanClaudeHistory(f.home, [f.project])).toEqual([]);

  await f.write(f.row('u1', null, 'user', 'Private historical project', { cwd: path.join(privateDirectory, 'old') }),
    f.row('a1', 'u1', 'assistant', 'Current project'));
  const [unsafe] = await scanClaudeHistory(f.home, [], { privateDirectory });
  await expect(readClaudeHistory(unsafe!)).rejects.toMatchObject({ code: 'history_unavailable' });
});

test.skipIf(process.platform !== 'linux')('retains historical Windows rows in a session continued on WSL', async () => {
  const f = await fixture();
  const scope = { privateDirectory: path.join(f.root, 'private') };
  await f.write(f.row('u1', null, 'user', 'Imported Desktop history', { cwd: 'E:\\synthetic-original-location' }),
    f.row('a1', 'u1', 'assistant', 'Current WSL project'));
  const [session] = await scanClaudeHistory(f.home, [], scope);
  expect((await readClaudeHistory(session!)).items.map(item => item.text)).toEqual(['Imported Desktop history', 'Current WSL project']);
  await f.write(f.row('u1', null, 'user', 'Hidden path', { cwd: 'E:\\Users\\demo\\.ssh' }),
    f.row('a1', 'u1', 'assistant', 'Current WSL project'));
  const [blocked] = await scanClaudeHistory(f.home, [], scope);
  await expect(readClaudeHistory(blocked!)).rejects.toMatchObject({ code: 'history_unavailable' });
});
