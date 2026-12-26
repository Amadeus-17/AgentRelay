import { describe, expect, it } from 'vitest';
import { validateMobileRpc } from '../../mobile-rpc-policy.js';
import { desktopAnswers, desktopImages, desktopSendMode, questionReceived, uniqueDesktopWriter } from './desktop-bridge.js';

describe('reopened Desktop session', () => {
  const live = { entrypoint: 'claude-desktop', messagingSocketPath: '/live.sock', state: 'desktopObserved', pid: 818 };
  const old = { ...live, messagingSocketPath: '/missing.sock', state: 'noMatch', pid: 819 };
  const select = (...list: typeof live[]) => uniqueDesktopWriter(list, item => item, async name => name === '/missing.sock');
  it('retains one verified process regardless of the order of obsolete registrations', async () => {
    for (const markers of [[live], [old, live], [live, old]]) {
      await expect(select(...markers)).resolves.toEqual({ marker: live, pid: live.pid });
    }
    await expect(select(old)).resolves.toBeUndefined();
  });
  it('keeps ambiguous identities, a remaining socket or a second writer blocked', async () => {
    for (const change of [{ state: 'unverified' }, { state: 'ambiguous' }, { state: 'desktopObserved' },
      { entrypoint: 'sdk-cli' }, { messagingSocketPath: '/still-open.sock' }, { messagingSocketPath: '' }]) {
      await expect(select(live, { ...old, ...change })).resolves.toBeUndefined();
    }
  });
});

const conversationId = '10000000-0000-4000-8000-000000000001';
const opId = '20000000-0000-4000-8000-000000000002';
const desktopTurn = '30000000-0000-4000-8000-000000000003';
const route = { conversationId, opId, desktopBinding: 'c'.repeat(64), runtimeKey: 'd'.repeat(64) };
describe('paired Claude Desktop controls', () => {
  it('confirms only a successful result from this Desktop question', () => {
    const tool = { type: 'tool_result', tool_use_id: 'tool_1' };
    const row = { type: 'user', sessionId: conversationId, entrypoint: 'claude-desktop', message: { content: [tool] } };
    expect(questionReceived([row], conversationId, 'tool_1')).toBe(true);
    expect(questionReceived([row], conversationId, 'tool_2')).toBe(false);
    for (const other of [{ sessionId: opId }, { entrypoint: 'sdk-cli' }, { isSidechain: true },
      { agent_id: 'child' }, { message: { content: [{ ...tool, is_error: true }] } }])
      expect(questionReceived([{ ...row, ...other }], conversationId, 'tool_1')).toBe(false);
  });
  it('requires a complete typed answer to the exact desktop question, never an empty approval', () => {
    const request = { id: 'one', toolName: 'AskUserQuestion', toolUseId: 'native', input: {},
      questions: [{ question: 'Color?', options: [{ label: 'Teal' }] },
        { question: 'Shapes?', multiSelect: true, options: [{ label: 'Square' }, { label: 'Circle' }] }],
      createdAt: '', expiresAt: '' };
    const answers = { 'Color?': 'Teal', 'Shapes?': ['Square', 'Circle'] };
    expect(desktopAnswers(request, answers)).toEqual(answers);
    expect(desktopAnswers(request, { ...answers, 'Color?': 'Other' })['Color?']).toBe('Other');
    expect(() => validateMobileRpc('provider/claude/respond',
      { ...route, desktopTurn, requestId: opId, allow: true, answers })).not.toThrow();
    for (const value of [undefined, {}, { 'Color?': 'Teal' }, { ...answers, stale: 'yes' },
      { ...answers, 'Color?': ['Teal'] }, { ...answers, 'Shapes?': [] }, { ...answers, 'Color?': ' ' },
      { ...answers, 'Shapes?': ['bad\0input'] }]) {
      expect(() => desktopAnswers(request, value)).toThrow();
    }
    expect(() => desktopAnswers({ ...request, toolName: 'Bash' }, answers)).toThrow();
    expect(() => desktopAnswers({ ...request, toolUseId: '' }, answers)).toThrow();
  });
  it('binds an append to the exact busy turn, independently of stop or permissions', () => {
    expect(desktopSendMode('idle', undefined)).toBeUndefined();
    expect(desktopSendMode('busy', desktopTurn, desktopTurn)).toEqual({ appendTo: desktopTurn });
    for (const state of ['idle', 'waiting', 'unknown']) {
      expect(() => desktopSendMode(state, desktopTurn, desktopTurn)).toThrow();
    }
    for (const stale of [undefined, opId, 'now', null]) {
      expect(() => desktopSendMode('busy', stale, desktopTurn)).toThrow();
    }
    expect(() => desktopSendMode('busy', desktopTurn, undefined)).toThrow();
    const send = { ...route, text: '后续步骤检查寄生', appendTo: desktopTurn };
    expect(() => validateMobileRpc('provider/claude/send', send)).not.toThrow();
    for (const invalid of [{ desktopBinding: undefined }, { runtimeKey: undefined }, { appendTo: 'invalid' },
      { priority: 'now' }, { desktopTurn }]) {
      expect(() => validateMobileRpc('provider/claude/send', { ...send, ...invalid })).toThrow();
    }
    expect(() => validateMobileRpc('provider/claude/stop', { ...route, desktopTurn, appendTo: desktopTurn })).toThrow();
  });
  it('admits the typed control and turn actions, without a command or local path from the client', () => {
    expect(() => validateMobileRpc('provider/claude/desktop', { ...route, enabled: true })).not.toThrow();
    expect(() => validateMobileRpc('provider/claude/stop', { ...route, desktopTurn })).not.toThrow();
    expect(() => validateMobileRpc('provider/claude/respond', { ...route, desktopTurn, requestId: opId, allow: false })).not.toThrow();
    expect(() => validateMobileRpc('provider/claude/desktop', { ...route, enabled: true, cwd: '/private' })).toThrow();
    expect(() => validateMobileRpc('provider/claude/respond', { ...route, desktopTurn, requestId: opId, allow: true, command: 'x' })).toThrow();
    expect(() => validateMobileRpc('provider/claude/stop', { ...route, desktopTurn: 'previous' })).toThrow();
  });
  it('checks the declared type against decoded bytes and rejects local references', () => {
    const data = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
    const file = { mimeType: 'image/png', data };
    expect(desktopImages([file])[0]?.extension).toBe('png');
    for (const bad of [{ ...file, data: 'file:///private' }, { ...file, mimeType: 'image/jpeg' }, { ...file, data: data + '!' }])
      expect(() => desktopImages([bad])).toThrow();
    expect(() => desktopImages(Array(9).fill(file))).toThrow();
    expect(() => validateMobileRpc('provider/claude/send', { ...route, text: 'picture', images: [{ ...file, path: 'x' }] })).toThrow();
  });
});
