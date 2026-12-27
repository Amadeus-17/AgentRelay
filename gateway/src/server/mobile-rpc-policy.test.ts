import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mobileRpcDirectories, validateMobileRpc } from './mobile-rpc-policy.js';

const message = { threadId: 'synthetic-thread', clientUserMessageId: 'synthetic-message',
  input: [{ type: 'text', text: 'Continue the synthetic task.', text_elements: [] }] };

describe('phone RPC parameter boundary', () => {
  it('permits only supported per-turn speeds and preserves effort checks', async () => {
    const rows = [{model:'available',serviceTiers:[{id:'priority'}],supportedReasoningEfforts:[{reasoningEffort:'xhigh'}]},
      {model:'slow'}, {model:'locked',locked:true,additionalSpeedTiers:['fast']}];
    const reader = {cachedModels:()=>rows,models:async()=>({data:rows,nextCursor:null,complete:true as const,generation:'t',fetchedAt:1})};
    const fast = {...message, model:'available',serviceTierForTurn:'priority'};
    expect(()=>validateMobileRpc('turn/start',fast,reader)).not.toThrow();
    expect(()=>validateMobileRpc('turn/start',{...fast,serviceTierForTurn:'default'},reader)).not.toThrow();
    for (const more of [{model:'locked'},{model:'slow'},{serviceTierForTurn:'admin'},{serviceTier:'priority'},{effort:'unknown'}])
      expect(()=>validateMobileRpc('turn/start',{...fast,...more},reader)).toThrow();
    for (const method of ['turn/steer','thread/queue/add','thread/settings/update'])
      expect(()=>validateMobileRpc(method,{...message,serviceTierForTurn:'priority'},reader)).toThrow();
    await validateMobileRpc('turn/start',fast,{...reader,cachedModels:()=>undefined});
  });
  it.each([
    ['thread/start', {}], ['thread/start', { cwd: path.resolve('synthetic-project') }],
    ['thread/resume', { threadId: 'synthetic-thread', excludeTurns: true }],
    ['thread/read', { threadId: 'synthetic-thread', includeTurns: false }],
    ['thread/turns/list', { threadId: 'synthetic-thread', limit: 20, itemsView: 'notLoaded' }],
    ['turn/start', { ...message, model: 'synthetic-model', effort: null }],
    ['turn/start', { ...message, effort: 'persistent' }],
    ['turn/start', { ...message, model: 'gpt-6.3-astra', effort: 'persistent' }],
    ['thread/start', { model: 'gpt-6.3-astra', effort: 'persistent' }],
    ['thread/settings/update', { threadId: message.threadId, effort: 'persistent' }],
    ['turn/start', { ...message, effort: 'xhigh' }], ['turn/start', { ...message, effort: 'ultra' }], ['thread/queue/add', message],
    ['turn/steer', { ...message, expectedTurnId: 'synthetic-turn' }],
    ['turn/interrupt', { threadId: 'synthetic-thread', turnId: 'synthetic-turn' }],
    ['getAuthStatus', { includeToken: false, refreshToken: false }],
    ['account/rateLimits/read', {}], ['account/rateLimits/read', undefined],
    ['thread/name/set', { threadId: 'synthetic-thread', name: 'Synthetic name' }],
  ])('preserves the current mobile caller shape for %s', (method, params) => {
    const before = JSON.stringify(params);
    expect(() => validateMobileRpc(method as string, params)).not.toThrow();
    expect(JSON.stringify(params)).toBe(before);
  });

  it('accepts only the queue action and message identity, never replacement content or native paths', () => {
    const method = 'provider/antigravity/queue/update';
    const input = { conversationId: '10000000-0000-4000-8000-000000000001', opId: '10000000-0000-4000-8000-000000000002',
      targetOpId: '10000000-0000-4000-8000-000000000003', action: 'send_now' };
    expect(() => validateMobileRpc(method, input)).not.toThrow();
    expect(() => validateMobileRpc(method, { ...input, action: 'cancel' })).not.toThrow();
    for (const extra of [{ action: 'stop' }, { targetOpId: 'wrong' }, { text: 'other' }, { messageId: input.opId }]) {
      expect(() => validateMobileRpc(method, { ...input, ...extra })).toThrow();
    }
  });

  it('rejects unknown efforts without a catalog, and never adds effort to steer, queue or Claude', () => {
    for (const effort of ['future', 'bad value', 'bad/path', 'x'.repeat(65), { mode: 'persistent' }, false]) {
      expect(() => validateMobileRpc('turn/start', { ...message, effort })).toThrow();
    }
    expect(() => validateMobileRpc('turn/steer', { ...message, expectedTurnId: 'turn', effort: 'persistent' })).toThrow();
    expect(() => validateMobileRpc('thread/queue/add', { ...message, effort: 'persistent' })).toThrow();
    const claude = { conversationId: '20000000-0000-4000-8000-000000000001', opId: '20000000-0000-4000-8000-000000000002', text: 'hello' };
    expect(() => validateMobileRpc('provider/claude/send', { ...claude, effort: 'high' })).not.toThrow();
    expect(() => validateMobileRpc('provider/claude/send', { ...claude, effort: 'persistent' })).toThrow();
  });

  it('accepts the phone-owned image bytes and asynchronous question text without a filesystem reference', () => {
    const input = [...message.input, { type: 'image', url: 'data:image/png;base64,aGVsbG8=' }];
    expect(() => validateMobileRpc('turn/start', { ...message, input })).not.toThrow();
    expect(() => validateMobileRpc('turn/steer', { ...message, expectedTurnId: 'turn',
      input: [{ type: 'text', text: 'Answer: synthetic\nMultiline is ordinary user text.', text_elements: [] }] })).not.toThrow();
  });

  it.each(['config', 'rawConfig', 'env', 'argv', 'hooks', 'tools', 'sandboxPolicy', 'developerInstructions', 'modelProvider'])
  ('rejects an unreviewed %s override before desktop dispatch', key => {
    expect(() => validateMobileRpc('thread/start', { [key]: { injected: 'synthetic' } })).toThrow();
    expect(() => validateMobileRpc('turn/start', { ...message, [key]: 'synthetic' })).toThrow();
  });

  it.each([
    { type: 'localImage', path: '/synthetic/private/session-secret' },
    { type: 'image', url: 'file:///synthetic/private/image.png' },
    { type: 'image', url: 'https://example.invalid/collect' },
    { type: 'image', url: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { type: 'image', url: 'data:image/png;base64,aGVsbG8=', path: '/synthetic/private/image.png' },
    { type: 'skill', name: 'synthetic', path: '/synthetic/private/SKILL.md' },
    { type: 'text', text: 'visible', text_elements: [{ type: 'file', path: '/synthetic/private/token' }] },
  ])('rejects nested implicit host access %#', input => {
    expect(() => validateMobileRpc('turn/start', { ...message, input: [input] })).toThrow();
    expect(() => validateMobileRpc('thread/queue/update', { threadId: 'synthetic-thread', queuedSubmissionId: 'queue', input: [input] })).toThrow();
  });

  it('preserves model/effort selection but leaves all permission profile and approval policy changes to the host', () => {
    expect(() => validateMobileRpc('thread/settings/update', { threadId: 'thread', model: 'synthetic', effort: 'medium' })).not.toThrow();
    for (const settings of [{ permissionProfileId: ':danger-full-access' }, { permissions: ':read-only' },
      { approvalPolicy: 'never' }, { permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
      { permissions: ':danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' },
      { permissions: ':workspace', permissionProfileId: ':danger-full-access' }]) {
      expect(() => validateMobileRpc('thread/settings/update', { threadId: 'thread', ...settings })).toThrow();
      expect(() => validateMobileRpc('thread/start', settings)).toThrow();
      expect(() => validateMobileRpc('turn/start', { ...message, ...settings })).toThrow();
    }
  });

  it('does not request tokens, force credential refresh or fetch an unbounded conversation in one frame', () => {
    for (const params of [{}, { includeToken: false }, { includeToken: true, refreshToken: false },
      { includeToken: false, refreshToken: true }, { includeToken: false, refreshToken: false, token: true }]) {
      expect(() => validateMobileRpc('getAuthStatus', params)).toThrow();
    }
    expect(() => validateMobileRpc('account/read', { refreshToken: true })).toThrow();
    expect(() => validateMobileRpc('thread/read', { threadId: 'thread', includeTurns: true })).toThrow();
    expect(() => validateMobileRpc('thread/resume', { threadId: 'thread', excludeTurns: false })).toThrow();
    expect(() => validateMobileRpc('thread/turns/list', { threadId: 'thread', limit: 10_000, itemsView: 'notLoaded' })).toThrow();
  });

  it('extracts only local project candidates for the separate asynchronous authorization step', () => {
    const cwd = path.resolve('synthetic-project');
    validateMobileRpc('thread/start', { cwd });
    expect(mobileRpcDirectories('thread/start', { cwd })).toEqual([cwd]);
    validateMobileRpc('skills/list', { cwds: [cwd] });
    expect(mobileRpcDirectories('skills/list', { cwds: [cwd] })).toEqual([cwd]);
    for (const value of ['relative', '\\\\synthetic-host\\share', '//synthetic-host/share', 'file:///work', '\\\\?\\C:\\work']) {
      expect(() => validateMobileRpc('thread/start', { cwd: value })).toThrow();
    }
    expect(() => validateMobileRpc('thread/resume', { threadId: 'thread', excludeTurns: true, cwd })).toThrow();
  });

  it('bounds bytes and structure and fails closed for a future or host administration method', () => {
    expect(() => validateMobileRpc('turn/start', { ...message, input: [{ type: 'text', text: 'x'.repeat(256 * 1024 + 1) }] })).toThrow();
    expect(() => validateMobileRpc('turn/start', { ...message, input: Array(22).fill(message.input[0]) })).toThrow();
    expect(() => validateMobileRpc('turn/start', { ...message, input: [] })).toThrow();
    expect(() => validateMobileRpc('thread/start', Object.create({ config: {} }))).toThrow();
    expect(() => validateMobileRpc('thread/start', JSON.parse('{"__proto__":{"env":{}}}'))).toThrow();
    for (const method of ['future/shell', 'fs/readFile', 'config/read', 'project/create', 'getConversationSummary']) {
      expect(() => validateMobileRpc(method, {})).toThrow();
    }
  });
});
