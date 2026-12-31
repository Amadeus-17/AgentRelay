import { expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodexMute, isCollabMuted } from './collab-mute.js';
import { discoverClaude } from './providers/claude/discovery.js';

it('matches scoped signals without muting promoted or ordinary conversations', () => {
  for (const title of ['Swarm task','[Claude]','[Antigravity]','[来自 Codex]', 'X (Verifier A)',
    '（Carbon核验）','（Neon）','（Claude审计）','（6 Pro终检）']) expect(isCollabMuted({ provider: 'codex', title })).toBe(true);
  for (const title of ['[↳ promoted]', 'My Swarm task', 'review', '[CodexHelp]', 'x-audit'])
    expect(isCollabMuted({ provider: 'antigravity', title })).toBe(false);
  expect(isCollabMuted({ provider: 'antigravity', isSide: true })).toBe(false);
  expect(isCollabMuted({ provider: 'antigravity', isSide: true, title: 'Swarm task' })).toBe(true);
  for (const source of ['exec', { subAgent: {} }]) expect(isCollabMuted({ provider: 'codex', source })).toBe(true);
  for (const title of ['x-audit','x-review','x-verify','x-idea-r2'])
    expect(isCollabMuted({ provider: 'claude', title })).toBe(true);
  for (const title of ['IDEA-R2', '[来自 Alice]']) expect(isCollabMuted({ provider: 'chatgpt', title })).toBe(true);
});

it('reloads a bounded optional manifest and isolates provider IDs', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mute-'));
  vi.stubEnv('LOCALAPPDATA', root);
  try {
    const file = path.join(root, 'DeskDuo', 'collab-thread-ids.jsonl');
    const check = (id: string) => isCollabMuted({ provider: 'codex', id });
    expect(check('a')).toBe(false);
    mkdirSync(path.dirname(file));
    writeFileSync(file, 'a\n{bad\n{"id":"b","provider":"claude"}\n{"id":"side","provider":"antigravity"}');
    expect(check('a')).toBe(true);
    expect(check('b')).toBe(false);
    expect(isCollabMuted({ provider: 'claude', id: 'b' })).toBe(true);
    expect(isCollabMuted({ provider: 'antigravity', id: 'side', isSide: true })).toBe(true);
    expect(isCollabMuted({ provider: 'antigravity', id: 'b', isSide: true })).toBe(false);
    writeFileSync(file, 'b');
    expect(check('b')).toBe(true);
    writeFileSync(file, 'b\n' + ' '.repeat(2097152));
    expect(check('b')).toBe(false);
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true }); }
});

it('marks manifest IDs on list rows, thread results and turn reconciliation without changing cached data', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mute-'));
  vi.stubEnv('LOCALAPPDATA', root);
  try {
    mkdirSync(path.join(root, 'DeskDuo'));
    writeFileSync(path.join(root, 'DeskDuo', 'collab-thread-ids.jsonl'), '{"provider":"codex","id":"quiet"}\n');
    const mute = new CodexMute();
    const thread = { id: 'quiet' };
    const normal = { id: 'normal' };
    const marked = { id: 'quiet', suppressNotification: true };
    expect(mute.markThread(thread)).toEqual(marked);
    expect(mute.markThread(normal)).toBe(normal);
    const list = { data: [thread, normal], nextCursor: 'next' };
    expect(mute.markRpcResult('thread/list', {}, list)).toEqual({ data: [marked, normal], nextCursor: 'next' });
    const unmuted = { data: [normal] };
    expect(mute.markRpcResult('thread/list', {}, unmuted)).toBe(unmuted);
    for (const method of ['thread/read', 'thread/start', 'thread/resume', 'thread/fork']) {
      expect(mute.markRpcResult(method, {}, { thread })).toEqual({ thread: marked, suppressNotification: true });
    }
    const turns = { data: [{ id: 'turn', status: 'completed' }] };
    expect(mute.markRpcResult('thread/turns/list', { threadId: thread.id }, turns))
      .toEqual({ ...turns, suppressNotification: true });
    expect(mute.markRpcResult('thread/turns/list', { threadId: normal.id }, turns)).toBe(turns);
    expect(list.data).toEqual([{ id: 'quiet' }, { id: 'normal' }]);
    expect(turns).not.toHaveProperty('suppressNotification');
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true }); }
});

it('marks collaboration sources and titles and remembers them for sparse reads', () => {
  const mute = new CodexMute();
  for (const row of [{ id: 'one', source: 'exec' }, { id: 'two', source: { subAgent: {} } }, { id: 'three', name: 'Swarm task' }]) {
    expect(mute.markThread(row)).toEqual({ ...row, suppressNotification: true });
    expect(mute.markRpcResult('thread/turns/list', { threadId: row.id }, { data: [] }))
      .toEqual({ data: [], suppressNotification: true });
  }
});

it('keeps list rows intact and marks sparse completions and approvals', () => {
  const mute = new CodexMute();
  const rows = { data: [{ id: 'a', source: 'exec' }, { id: 'b', name: 'chat' }] };
  const before = structuredClone(rows);
  mute.result(rows, true);
  expect(rows).toEqual(before);
  for (const method of ['turn/completed','thread/status/changed','item/tool/requestApproval']) {
    expect(mute.mark({ method, params: { threadId: 'a' } }).params).toMatchObject({ suppressNotification: true });
    expect(mute.mark({ method, params: { threadId: 'b' } }).params).toEqual({ threadId: 'b' });
  }
});

it('mutes completions for collab-thread-ids manifest entries while still allowing blocking approvals', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mute-approval-'));
  vi.stubEnv('LOCALAPPDATA', root);
  try {
    mkdirSync(path.join(root, 'DeskDuo'));
    writeFileSync(path.join(root, 'DeskDuo', 'collab-thread-ids.jsonl'), '{"provider":"codex","id":"dispatched-task"}\n');
    const mute = new CodexMute();
    expect(isCollabMuted({ provider: 'codex', id: 'dispatched-task' })).toBe(true);
    expect(isCollabMuted({ provider: 'codex', id: 'dispatched-task' }, { forApproval: true })).toBe(false);
    expect(mute.check({ threadId: 'dispatched-task' })).toBe(true);
    expect(mute.checkApproval({ threadId: 'dispatched-task' })).toBe(false);
    // Non-interactive sources and Swarm titles remain muted even for approvals.
    expect(mute.checkApproval({ threadId: 'swarm-1', title: 'Swarm task' })).toBe(true);
    expect(mute.checkApproval({ threadId: 'exec-1', source: 'exec' })).toBe(true);
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true }); }
});

it('retains Claude sessions and uses only the first user permission mode', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sessions-'));
  try {
    mkdirSync(path.join(root, 'project'));
    for (const [i, type] of ['auto','plan','agent-name','session-owner'].entries()) {
      const user = (permissionMode: string) => ({ type: 'user', cwd: '/mnt/d/work', permissionMode,
        message: { role: 'user', content: 'normal' } });
      writeFileSync(path.join(root, 'project', '12345678-1234-4123-8123-12345678901' + i + '.jsonl'),
        [{ type }, user(i === 1 ? 'plan' : 'auto'), user('plan')].map(row => JSON.stringify(row)).join('\n'));
    }
    const rows = await discoverClaude({ projectsRoots: [root] });
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(!!row.collabMuted).toBe(!row.id.endsWith('0'));
  } finally { rmSync(root, { recursive: true }); }
});
