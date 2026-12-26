import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUTLER_STYLE_MAX_LENGTH,
  buildEffectiveButlerStyle,
  createEmptyButlerState,
  DEFAULT_COMPANION_SETTINGS,
  getButlerStyleBudget,
  isConfirmedBackgroundThread,
  pickButlerActiveThread,
  resolveButlerDisplayName,
  shouldSpeakButlerReply,
  toButlerPinned,
} from '../src/ui/butler/companion-settings';

test('toButlerPinned carries exact provider, id, and scope from active thread ref', () => {
  const antigravityThread = {
    agent: 'antigravity' as const,
    id: 'ag-running-2',
    ref: { gateway: 'https://gw.local', provider: 'antigravity' as const, conversationId: 'ag-running-2' },
  };
  assert.deepEqual(toButlerPinned(antigravityThread), {
    agent: 'antigravity',
    id: 'ag-running-2',
  });

  const claudeScope = '["native",null,null,"claude-main"]';
  const claudeThread = {
    agent: 'claude' as const,
    id: 'claude-wait-9',
    ref: { gateway: 'https://gw.local', provider: 'claude' as const, conversationId: 'claude-wait-9', scope: claudeScope },
  };
  assert.deepEqual(toButlerPinned(claudeThread), {
    agent: 'claude',
    id: 'claude-wait-9',
    scope: claudeScope,
  });
  assert.equal(toButlerPinned(null), undefined);
  assert.equal(toButlerPinned(undefined), undefined);
});

test('createEmptyButlerState explicitly resets every ephemeral field so patch cannot leave stale draft/target/photos', () => {
  const dirty = {
    open: true,
    busy: true,
    input: '草稿文字',
    lines: [{ mine: true, text: 'hello' }],
    photos: [{ id: 'p1' }],
    choices: [{ id: 'p1' }],
    include: [1],
    why: '附图原因',
    target: { id: 'codex-1' },
    pinned: { id: 'codex-1' },
    draft: '待发送草稿',
    options: [{ id: 'codex-1' }],
    picker: true,
    hint: '旧提示',
  };
  const cleared = { ...dirty, ...createEmptyButlerState(true) };
  assert.equal(cleared.open, true);
  assert.equal(cleared.busy, false);
  assert.equal(cleared.input, '');
  assert.deepEqual(cleared.lines, []);
  assert.deepEqual(cleared.photos, []);
  assert.equal(cleared.choices, undefined);
  assert.equal(cleared.include, undefined);
  assert.equal(cleared.why, undefined);
  assert.equal(cleared.target, undefined);
  assert.equal(cleared.pinned, undefined);
  assert.equal(cleared.draft, undefined);
  assert.equal(cleared.options, undefined);
  assert.equal(cleared.picker, false);
  assert.equal(cleared.hint, undefined);
});

test('shouldSpeakButlerReply requires open, visible, enabled, mounted, matching epoch/origin, and voiceTts', () => {
  const valid = {
    mounted: true,
    epochMatches: true,
    isOpen: true,
    isEnabled: true,
    visibilityState: 'visible' as DocumentVisibilityState,
    documentHidden: false,
    voiceTts: true,
    originMatches: true,
    ttsSupported: true,
  };
  assert.equal(shouldSpeakButlerReply(valid), true);
  assert.equal(shouldSpeakButlerReply({ ...valid, isOpen: false }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, mounted: false }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, visibilityState: 'hidden' }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, documentHidden: true }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, voiceTts: false }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, epochMatches: false }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, originMatches: false }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, isEnabled: false }), false);
  assert.equal(shouldSpeakButlerReply({ ...valid, ttsSupported: false }), false);
});

test('resolveButlerDisplayName unifies Drawer and Butler character names across renames and personas', () => {
  assert.equal(resolveButlerDisplayName(DEFAULT_COMPANION_SETTINGS, false), '小璃');
  assert.equal(resolveButlerDisplayName(DEFAULT_COMPANION_SETTINGS, true), '星轨管家');
  assert.equal(
    resolveButlerDisplayName({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'cloud-fox', avatarLocked: true }, false),
    '绒耳灵狐',
  );
  assert.equal(
    resolveButlerDisplayName({ ...DEFAULT_COMPANION_SETTINGS, customName: '  阿星  ' }, false),
    '阿星',
  );
  assert.equal(
    resolveButlerDisplayName({ ...DEFAULT_COMPANION_SETTINGS, customName: '阿星' }, true),
    '阿星',
  );
});

test('buildEffectiveButlerStyle and getButlerStyleBudget keep customName and callMe intact without mid-word truncation', () => {
  assert.equal(BUTLER_STYLE_MAX_LENGTH, 240);

  // Full 150-char description + max-length customName (16) + callMe (16) fits comfortably within 240
  const desc150 = '测'.repeat(150);
  const maxName = '名字'.repeat(8); // 16 chars
  const maxCallMe = '称呼'.repeat(8); // 16 chars
  const budget150 = getButlerStyleBudget(desc150, { customName: maxName, callMe: maxCallMe });
  assert.equal(budget150.overLimit, false);
  assert.equal(budget150.effectiveLength, 198);
  assert.equal(budget150.remaining, 42);
  assert.ok(budget150.effective.includes(`你的名字是「${maxName}」`));
  assert.ok(budget150.effective.includes(`称呼对方为「${maxCallMe}」`));
  assert.ok(budget150.effective.startsWith(desc150));

  // If description was filled to 240 chars first and name/callMe added later, name/callMe are NEVER chopped mid-word
  const desc240 = '说'.repeat(240);
  const budgetOver = getButlerStyleBudget(desc240, { customName: '星野小璃', callMe: '周老师' });
  assert.equal(budgetOver.overLimit, true);
  assert.equal(budgetOver.effectiveLength, 240);
  assert.ok(budgetOver.effective.endsWith('，你的名字是「星野小璃」，称呼对方为「周老师」'));

  // Exact alignment with gateway cap
  const effective = buildEffectiveButlerStyle(desc240, { customName: '星野小璃', callMe: '周老师' });
  assert.equal(effective.length, BUTLER_STYLE_MAX_LENGTH);
  assert.ok(effective.includes('你的名字是「星野小璃」'));
  assert.ok(effective.includes('称呼对方为「周老师」'));
});

test('pickButlerActiveThread prioritizes waiting > running > confirmed background and strictly excludes stale', () => {
  const idle = { id: 'idle-1', state: 'idle' };
  const staleA = { id: 'stale-1', state: 'idle', backgroundRunning: false, backgroundState: 'stale' as const };
  const staleB = { id: 'stale-2', state: 'idle', backgroundRunning: true, backgroundState: 'stale' as const };
  const untypedBg = { id: 'legacy-bg', state: 'idle', backgroundRunning: true };
  const confirmedBg = { id: 'bg-1', state: 'idle', backgroundRunning: true, backgroundState: 'active' as const };
  const running = { id: 'run-1', state: 'running' };
  const waiting = { id: 'wait-1', state: 'waiting' };

  assert.equal(isConfirmedBackgroundThread(staleA), false);
  assert.equal(isConfirmedBackgroundThread(staleB), false);
  assert.equal(isConfirmedBackgroundThread(untypedBg), false);
  assert.equal(isConfirmedBackgroundThread(confirmedBg), true);

  // Pure stale / legacy untyped background must NOT be picked as active
  assert.equal(pickButlerActiveThread([idle, staleA, staleB, untypedBg]), undefined);
  // Confirmed pure-background session IS picked when no waiting/running exists
  assert.equal(pickButlerActiveThread([idle, staleA, confirmedBg])?.id, 'bg-1');
  // Foreground running takes precedence over confirmed background
  assert.equal(pickButlerActiveThread([confirmedBg, running])?.id, 'run-1');
  // Waiting takes precedence over both foreground running and confirmed background
  assert.equal(pickButlerActiveThread([confirmedBg, running, waiting])?.id, 'wait-1');
});
