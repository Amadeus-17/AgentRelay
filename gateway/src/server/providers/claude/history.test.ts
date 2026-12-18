import { appendFile, link, mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { ClaudeProject } from '../../../shared/claude.js';
import { projectClaudeRecord, readClaudeHistory, scanClaudeHistory } from './history.js';

const roots: string[] = [];
const id = '10000000-0000-4000-8000-000000000001';
const otherId = '10000000-0000-4000-8000-000000000002';
const time = '2026-12-03T12:00:00.000Z';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'agentrelay-claude-history-'));
  roots.push(root);
  const home = path.join(root, 'claude');
  const cwd = path.join(root, 'project');
  const folder = path.join(home, 'projects', '-synthetic-project');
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

test('bounds an 80 MiB transcript to its newest 64 MiB and explicitly marks truncation', async () => {
  const f = await fixture();
  const handle = await open(f.file, 'w');
  try {
    await handle.write(JSON.stringify(f.row('old', null, 'user', 'old prompt')) + '\n', 0, 'utf8');
    const suffix = '\n' + [f.row('u1', null, 'user', 'recent compacted prompt'),
      f.row('a1', 'u1', 'assistant', 'recent answer')].map(row => JSON.stringify(row)).join('\n') + '\n';
    await handle.write(suffix, 80 * 1024 * 1024, 'utf8');
  } finally { await handle.close(); }
  const page = await readClaudeHistory(await f.session());
  expect(page.truncated).toBe(true);
  expect(page.items.map(row => row.text)).toEqual(['recent compacted prompt', 'recent answer']);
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

test('retains compact summaries without following logicalParentUuid and bounds tool detail', async () => {
  const f = await fixture();
  await f.write(f.row('u1', null, 'user', 'Old full conversation'),
    { ...f.row('boundary', null, 'system', ''), logicalParentUuid: 'u1' },
    f.row('summary', 'boundary', 'user', 'Compacted context', { isCompactSummary: true }),
    f.row('a1', 'summary', 'assistant', [{ type: 'tool_use', id: 'large', name: 'Bash', input: { command: 'x'.repeat(40_000) } }]),
    f.row('a2', 'a1', 'assistant', [{ type: 'redacted_thinking', data: 'private' }, { type: 'text', text: 'Current answer' }]));
  const page = await readClaudeHistory(await f.session());
  expect(page.items[0]?.text).toBe('Compacted context');
  expect(JSON.stringify(page)).not.toContain('Old full conversation');
  expect(page.items.find(row => row.kind === 'tool')?.detailText?.length).toBeLessThan(25_000);
  expect(JSON.stringify(page)).not.toContain('private');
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
