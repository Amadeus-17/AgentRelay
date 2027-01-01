import { gateway } from '../src/gateway';
import type { CodexChannel } from '../src/codex-channel';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { act, createElement } from 'react';
import { withProbe } from './with-probe';
import { PermissionButton } from '../src/ui/Chat';
import type { ChatModel } from '../src/ui/types';
import { expect, it, vi } from 'vitest';
import { createCodexDrafts } from '../src/codex-drafts';
import { belongsToComputer, notificationComputer, sameConnection } from '../src/computers';
import { AsyncQuestionIndex } from '../src/codex-async-questions';
import { allowedProfiles, threadModelSettings, useCodexModels } from '../src/codex-models';
import { claudePermissionChoice } from '../src/agent-models';

vi.mock('../src/gateway', async original => ({
  ...await original<typeof import('../src/gateway')>(),
  gateway: { readCodexModelDefaults: vi.fn(), listCodexModels: vi.fn() },
}));

it('rejects a stale connection after A to B to A and scopes removal by exact origin', () => {
  const a = { computerId: 'a', connectionVersion: 1 };
  expect(sameConnection(a, { ...a, computerId: 'b' })).toBe(false);
  expect(sameConnection(a, { ...a, connectionVersion: 3 })).toBe(false);
  expect(belongsToComputer('["agent-permission","claude","a","thread"]', 'a')).toBe(true);
  expect(belongsToComputer('deskduo:provider-operation:["aa","claude","thread"]', 'a')).toBe(false);
});

it('scopes skipped questions to both gateway and conversation', () => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: values.get.bind(values), setItem: values.set.bind(values) });
  try {
    new AsyncQuestionIndex('t', 'a').skip(['q']);
    expect(new AsyncQuestionIndex('t', 'a').isSkipped('q')).toBe(true);
    expect(new AsyncQuestionIndex('t', 'b').isSkipped('q')).toBe(false);
    expect(new AsyncQuestionIndex('other', 'a').isSkipped('q')).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

it('keeps allowed custom Codex profiles and reads the matching thread only', () => {
  const data = [{ id: 'custom', allowed: true }, { id: ':danger-full-access', allowed: false }];
  expect(allowedProfiles({ data })).toEqual([data[0]]);
  const response = { thread: { id: 't' }, sandboxPolicy: { type: 'readOnly' } };
  expect(threadModelSettings(response, 't')?.permission).toBe(':read-only');
  expect(threadModelSettings(response, 'other')).toBeUndefined();
});

it('ignores saved elevated choices when a Claude conversation becomes protected', () => {
  expect(claudePermissionChoice(['default', 'acceptEdits', 'plan'], { permissionLocked: true }, 'acceptEdits'))
    .toEqual({ locked: true, mode: 'plan', options: ['plan'] });
  expect(claudePermissionChoice(undefined, {}, 'acceptEdits').mode).toBeUndefined();
});

it('resolves a background target only for the original pairing', () => {
  const pc = { id: 'B', origin: 'lab', name: 'Lab' };
  expect(notificationComputer([pc], { gateway: 'lab', computerId: 'B' })).toBe(pc);
  expect(notificationComputer([pc], { gateway: 'lab', computerId: 'old' })).toBeUndefined();
  expect(notificationComputer([], { gateway: 'lab' })).toBeUndefined();
});

it('migrates old fallback drafts without overwriting drafts already under the canonical origin', async () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: values.set.bind(values),
    removeItem: values.delete.bind(values) };
  const old = createCodexDrafts(storage);
  old.open('fallback', 't').edit('keep');
  old.open('fallback', 'other').edit('previous');
  old.open('canonical', 'other').edit('newer');
  await createCodexDrafts(storage).migrateOrigin('fallback', 'canonical');
  const current = createCodexDrafts(storage);
  expect(current.open('canonical', 't').get().text).toBe('keep');
  expect(current.open('canonical', 'other').get().text).toBe('newer');
});

it('requires a second tap before full access and blocks confirmation when a task starts', async () => {
  const select = vi.fn();
  const chat = { permissionSettings: { value: ':workspace', label: '默认权限', note: '', select,
    options: [{ value: ':danger-full-access', label: '完全访问' }] } } as unknown as ChatModel;
  let tree!: ReturnType<typeof PermissionButton>;
  let blocked = false;
  function Probe() { tree = PermissionButton({ chat, blocked }); return null; }
  await withProbe(Probe, async root => {
    const children = () => tree.props.children;
    const choices = () => children()[1].props.children.props.children[0].props.children;
    await act(() => children()[0].props.onClick());
    await act(() => choices()[2][0].props.onClick());
    expect(select).not.toHaveBeenCalled();
    expect(choices()[0].props.children).toContain('不再逐次审批');
    blocked = true;
    await act(() => root.render(createElement(Probe)));
    expect(choices()[2].props.disabled).toBe(true);
    await act(() => choices()[2].props.onClick());
    expect(select).not.toHaveBeenCalled();
    blocked = false;
    await act(() => root.render(createElement(Probe)));
    await act(() => choices()[2].props.onClick());
    expect(select).toHaveBeenCalledExactlyOnceWith(':danger-full-access');
  });
});

it('cancels a pending permission change on turn start and keeps a newer native permission event over a late ACK', async () => {
  const defaults = vi.mocked(gateway.readCodexModelDefaults).mockResolvedValue({
    data: [{ id: ':workspace', allowed: true }, { id: ':read-only', allowed: true }],
  });
  const models = vi.mocked(gateway.listCodexModels).mockResolvedValue({});
  let receive!: (event: ServerMessage) => void;
  let control!: ReturnType<typeof useCodexModels>['permissionSettings'];
  const read = { thread: { id: 't', cwd: '/work', status: { type: 'idle' } }, activePermissionProfile: { id: ':workspace' } };
  const rpc = vi.fn().mockResolvedValue(read);
  const channel = { rpc, subscribe(handler: typeof receive) { receive = handler; return () => {}; } } as unknown as CodexChannel;
  function Probe() {
    control = useCodexModels(channel, 't', true, { origin: 'pc', cwd: '/work' }).permissionSettings;
    return null;
  }
  try {
    await withProbe(Probe, async () => {
      expect(control.disabled).toBe(false);
      await act(async () => {
        const pending = control.select(':read-only');
        receive({ type: 'event', method: 'turn/started', params: { threadId: 't' } } as ServerMessage);
        await expect(pending).rejects.toThrow('对话状态已变化');
      });
      expect(rpc.mock.calls.every(([name]) => name === 'thread/read')).toBe(true);
      rpc.mockResolvedValueOnce(read).mockImplementationOnce(async () => {
        receive({ type: 'event', method: 'thread/settings/updated',
          params: { threadId: 't', threadSettings: { activePermissionProfile: { id: 'newer' } } } } as ServerMessage);
        return {};
      });
      await act(async () => { await control.select(':read-only'); });
      expect(rpc).toHaveBeenLastCalledWith('thread/settings/update', {
        threadId: 't', permissions: ':read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
      }, true);
      expect(control.value).toBe('newer');
    });
  } finally { defaults.mockRestore(); models.mockRestore(); }
});
