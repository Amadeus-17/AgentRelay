import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPANION_ART,
  COMPANION_SKINS,
  DA_FEI_YU_SPRITE_SPEC,
  resolveCompanionExpressionKey,
  resolveCompanionPortrait,
} from '../src/assets/companions';
import {
  buildButlerPreviousHistory,
  BUTLER_ROLES,
  BUTLER_STYLE_MAX_LENGTH,
  buildEffectiveButlerStyle,
  createEmptyButlerState,
  DEFAULT_COMPANION_SETTINGS,
  describePersonaCombo,
  getButlerStyleBudget,
  isConfirmedBackgroundThread,
  isProStyle,
  pickButlerActiveThread,
  resolveButlerAvatar,
  resolveButlerDisplayName,
  resolveDefaultButlerName,
  resolveSkinSwitchStyle,
  shouldSpeakButlerReply,
  SKIN_PERSONA_PRESETS,
  toButlerPinned,
} from '../src/ui/butler/companion-settings';
import {
  buildButlerAskPayload,
  formatButlerError,
  negotiateButlerCapabilities,
  shouldApplyActiveViewId,
} from '../src/ui/butler/protocol';
import { ButlerDeliveryTracker } from '../src/ui/butler/delivery-tracker';
import { withChatDelivery } from '../src/chat-delivery';
import type { ChatActions, ChatModel, DeliveryUpdate } from '../src/ui/types';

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

test('da-fei-yu skin resolution, default name, expression keys, and 8-frame sprite strip spec', () => {
  const fishSettings = {
    ...DEFAULT_COMPANION_SETTINGS,
    avatar: 'da-fei-yu' as const,
    avatarLocked: true,
  };
  assert.equal(resolveButlerAvatar(fishSettings, false), 'da-fei-yu');
  assert.equal(resolveDefaultButlerName(fishSettings, false), '大肥鱼');
  assert.equal(resolveButlerDisplayName(fishSettings, false), '大肥鱼');
  assert.equal(resolveButlerDisplayName({ ...fishSettings, customName: '蓝胖子' }, false), '蓝胖子');

  // Consistent expression key mapping including dizzy -> shy
  assert.equal(resolveCompanionExpressionKey('da-fei-yu', 'idle'), 'idle');
  assert.equal(resolveCompanionExpressionKey('da-fei-yu', 'happy'), 'happy');
  assert.equal(resolveCompanionExpressionKey('da-fei-yu', 'speaking'), 'happy');
  assert.equal(resolveCompanionExpressionKey('da-fei-yu', 'shy'), 'shy');
  assert.equal(resolveCompanionExpressionKey('da-fei-yu', 'dizzy'), 'shy');
  assert.equal(resolveCompanionExpressionKey('xiao-li', 'dizzy'), 'shy');

  // Portrait resolution & 8-frame sprite strip metadata
  assert.equal(resolveCompanionPortrait('da-fei-yu', 'idle'), COMPANION_ART.daFeiYu.idle);
  assert.equal(resolveCompanionPortrait('da-fei-yu', 'happy'), COMPANION_ART.daFeiYu.happy);
  assert.equal(resolveCompanionPortrait('da-fei-yu', 'speaking'), COMPANION_ART.daFeiYu.happy);
  assert.equal(resolveCompanionPortrait('da-fei-yu', 'dizzy'), COMPANION_ART.daFeiYu.idle);
  assert.equal(resolveCompanionPortrait('xiao-li', 'dizzy'), COMPANION_ART.xiaoLi.shy);

  const fishSkin = COMPANION_SKINS['da-fei-yu'];
  assert.equal(fishSkin.chibiSrc, COMPANION_ART.daFeiYu.chibi);
  assert.equal(fishSkin.petStripSrc, COMPANION_ART.daFeiYu.petStrip);
  assert.equal(fishSkin.stageLayers?.length, 2);
  assert.ok(fishSkin.spriteStrip);
  assert.equal(fishSkin.spriteStrip, DA_FEI_YU_SPRITE_SPEC);
  assert.equal(fishSkin.spriteStrip.frames, 8);
  assert.equal(fishSkin.spriteStrip.cellSize, 160);
  assert.equal(fishSkin.spriteStrip.baselineY, 154);
  assert.deepEqual(fishSkin.spriteStrip.frameMap.idle, [0, 1]);
  assert.deepEqual(fishSkin.spriteStrip.frameMap.thinking, [2, 3]);
  assert.equal(fishSkin.spriteStrip.frameMap.happy, 4);
  assert.equal(fishSkin.spriteStrip.frameMap.listening, 5);
  assert.equal(fishSkin.spriteStrip.frameMap.sleep, 6);
  assert.equal(fishSkin.spriteStrip.frameMap.warn, 7);
  assert.equal(fishSkin.spriteStrip.frameMap.tickle, 7);
});

test('COMPANION_SKINS has zero cat-talk ("喵") leaks on da-fei-yu, cloud-fox, pro-butler, and custom skins', () => {
  const nonCatSkins = ['da-fei-yu', 'cloud-fox', 'pro-butler', 'custom'] as const;
  for (const id of nonCatSkins) {
    const skin = COMPANION_SKINS[id];
    const allCopy = [
      ...skin.greetings,
      skin.patLine,
      skin.dizzyLine,
      skin.tapBubble,
      ...skin.petBubbles.idle,
      skin.petBubbles.running,
      skin.petBubbles.waiting,
      skin.petBubbles.error,
      skin.petBubbles.sleep,
      skin.petBubbles.tickle,
    ];
    for (const line of allCopy) {
      assert.equal(
        line.includes('喵'),
        false,
        `Skin "${id}" leaked cat copy ("喵"): ${line}`,
      );
    }
  }
  // Confirm xiao-li keeps its authentic cat personality
  assert.ok(COMPANION_SKINS['xiao-li'].patLine.includes('喵'));
  assert.ok(COMPANION_SKINS['xiao-li'].petBubbles.idle.some(line => line.includes('喵')));
});

test('isProStyle and resolveButlerAvatar do not snap unlocked companion skins to pro-butler on minor style edits', () => {
  assert.equal(isProStyle(BUTLER_ROLES[0]), false);
  assert.equal(isProStyle(BUTLER_ROLES[1]), true);

  // Minor edits to default or custom companion styles must NOT trigger pro-butler auto-snap
  const minorEdits = [
    '猫娘小璃，灵巧温柔，言简意赅',
    '温柔简洁，先列关键结论',
    '大肥鱼，胖乎乎爱吐泡泡，回报简洁清晰',
    '绒耳灵狐，语气轻快，不要啰嗦',
    '猫娘小璃，像专业管家一样先说结论',
  ];
  for (const edited of minorEdits) {
    assert.equal(isProStyle(edited), false, `Unexpected pro-style snap for: ${edited}`);
    assert.equal(
      resolveButlerAvatar({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'xiao-li', avatarLocked: false }, isProStyle(edited)),
      'xiao-li',
    );
    assert.equal(
      resolveButlerAvatar({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'da-fei-yu', avatarLocked: false }, isProStyle(edited)),
      'da-fei-yu',
    );
    assert.equal(
      resolveButlerAvatar({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'cloud-fox', avatarLocked: false }, isProStyle(edited)),
      'cloud-fox',
    );
  }

  // Explicit pro role preset switches default unlocked xiao-li -> pro-butler, without clobbering da-fei-yu
  assert.equal(isProStyle('专业管家，先给结论再列细节'), true);
  assert.equal(
    resolveButlerAvatar({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'xiao-li', avatarLocked: false }, true),
    'pro-butler',
  );
  assert.equal(
    resolveButlerAvatar({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'da-fei-yu', avatarLocked: false }, true),
    'da-fei-yu',
  );
  assert.equal(
    resolveButlerAvatar({ ...DEFAULT_COMPANION_SETTINGS, avatar: 'pro-butler', avatarLocked: true }, false),
    'pro-butler',
  );
});

test('buildButlerPreviousHistory builds up to 6 alternating turns, skips error-only lines, and truncates cleanly to <=450 chars', () => {
  const longText = '长'.repeat(500);
  const lines = [
    { mine: true, text: '第一问' },
    { text: '第一答' },
    { mine: true, text: '第二问' },
    { text: '出错了，请稍后重试' }, // error-only line skipped
    { text: '第二答（有效）' },
    { text: '显式标记错误', error: true }, // explicit error flag skipped
    { mine: true, text: '   ' }, // blank skipped
    { mine: true, text: '第三问' },
    { text: '第三答' },
    { mine: true, text: '第四问' },
    { text: longText },
  ];

  const history = buildButlerPreviousHistory(lines);
  assert.equal(history.length, 6);
  assert.equal(history[0], '用户: 第二问');
  assert.equal(history[1], '管家: 第二答（有效）');
  assert.equal(history[2], '用户: 第三问');
  assert.equal(history[3], '管家: 第三答');
  assert.equal(history[4], '用户: 第四问');
  assert.ok(history[5].startsWith('管家: '));
  assert.ok(history[5].endsWith('…'));
  assert.equal(history[5].length, 450);
  for (const entry of history) {
    assert.ok(entry.length <= 450);
  }
});

test('Phase 3 TDD: 4-way capability negotiation & V2 vs legacy V1 ask payload rules', () => {
  const threadA = {
    agent: 'codex' as const,
    id: 'thread-a',
    ref: { gateway: 'https://gw.local', provider: 'codex' as const, conversationId: 'thread-a' },
  };
  const threadB = {
    agent: 'claude' as const,
    id: 'thread-b',
    ref: { gateway: 'https://gw.local', provider: 'claude' as const, conversationId: 'thread-b', scope: '["wsl","Ubuntu","u","s"]' },
  };

  // 1. New Mobile + New Gateway (protocolVersion: 2, DSH available)
  const v2 = negotiateButlerCapabilities({
    available: true,
    protocolVersion: 2,
    capabilities: { viewId: true, splitContext: true, verifyTarget: true, errorCodes: true, blockers: true, brief: true, localStatus: true },
  });
  assert.equal(v2.isV2, true);
  assert.equal(v2.canLocalStatus, true);
  assert.equal(v2.canModel, true);
  assert.equal(v2.capabilities.verifyTarget, true);

  const v2Payload = buildButlerAskPayload({
    gateway: 'https://gw.local',
    text: '让图表排版检查第六章',
    style: SKIN_PERSONA_PRESETS['da-fei-yu'].style,
    previous: ['用户: 查状态'],
    openedFrom: { row: threadA, fresh: true },
    explicitPin: threadB,
    activeViewId: 'view_12345678',
    intentHint: { kind: 'status' },
    negotiated: v2,
  });
  assert.deepEqual(v2Payload.openedFrom, { agent: 'codex', id: 'thread-a', fresh: true });
  assert.deepEqual(v2Payload.explicitPin, { agent: 'claude', id: 'thread-b', scope: '["wsl","Ubuntu","u","s"]' });
  assert.equal(v2Payload.activeViewId, 'view_12345678');
  assert.deepEqual(v2Payload.intentHint, { kind: 'status' });
  assert.equal('pinned' in v2Payload, false, 'V2 splitContext must NOT send legacy pinned');

  // 2. New Mobile + New Gateway (DSH missing, localStatus: true)
  const v2NoDsh = negotiateButlerCapabilities({
    available: false,
    reason: 'missing',
    protocolVersion: 2,
    capabilities: { viewId: true, splitContext: true, verifyTarget: true, errorCodes: true, blockers: true, brief: false, localStatus: true },
  });
  assert.equal(v2NoDsh.isV2, true);
  assert.equal(v2NoDsh.canLocalStatus, true);
  assert.equal(v2NoDsh.canModel, false);
  assert.equal(v2NoDsh.capabilities.brief, false);

  // 3. New Mobile + Old Gateway (no protocolVersion)
  const legacy = negotiateButlerCapabilities({ available: true });
  assert.equal(legacy.isV2, false);
  assert.equal(legacy.canModel, true);
  assert.equal(legacy.capabilities.verifyTarget, false);
  assert.equal(legacy.capabilities.viewId, false);
  assert.equal(legacy.capabilities.splitContext, false);
  // Stray reason field on available: true (as in legacy status fixtures) must NOT mark disabled
  assert.equal(negotiateButlerCapabilities({ available: true, reason: 'disabled' }).canModel, true);
  assert.equal(negotiateButlerCapabilities({ available: false, reason: 'disabled' }).canModel, false);
  assert.equal(negotiateButlerCapabilities({ available: false, reason: 'disabled' }).canLocalStatus, false);

  // CRITICAL: openedFrom MUST NEVER be auto-sent as legacy pinned!
  const legacyFromChatA = buildButlerAskPayload({
    gateway: 'https://gw.local',
    text: '请让图表排版检查第六章',
    style: BUTLER_ROLES[0],
    previous: [],
    openedFrom: { row: threadA, fresh: true },
    explicitPin: undefined,
    activeViewId: 'view_should_strip',
    intentHint: { kind: 'status' },
    negotiated: legacy,
  });
  assert.equal('pinned' in legacyFromChatA, false, 'Legacy gateway MUST NOT receive openedFrom as pinned');
  assert.equal('openedFrom' in legacyFromChatA, false);
  assert.equal('explicitPin' in legacyFromChatA, false);
  assert.equal('activeViewId' in legacyFromChatA, false);
  assert.equal('intentHint' in legacyFromChatA, false);

  // ONLY when user explicitly pinned should legacy pinned be sent
  const legacyManualPin = buildButlerAskPayload({
    gateway: 'https://gw.local',
    text: '查进展',
    style: BUTLER_ROLES[0],
    previous: [],
    openedFrom: { row: threadA, fresh: true },
    explicitPin: threadB,
    negotiated: legacy,
  });
  assert.deepEqual(legacyManualPin.pinned, { agent: 'claude', id: 'thread-b', scope: '["wsl","Ubuntu","u","s"]' });
});

test('Phase 3 TDD: activeViewId updates ONLY on card-bearing reply while open and never on draft/failed/closed/out-of-order', () => {
  assert.equal(shouldApplyActiveViewId({
    kind: 'reply',
    viewId: 'view_BC_123456',
    sourceCount: 2,
    isOpen: true,
    epochMatches: true,
    originMatches: true,
  }), true);
  // Cardless reply must NOT overwrite activeViewId
  assert.equal(shouldApplyActiveViewId({
    kind: 'reply',
    viewId: 'view_empty_1234',
    sourceCount: 0,
    isOpen: true,
    epochMatches: true,
    originMatches: true,
  }), false);
  // Draft must NEVER overwrite activeViewId
  assert.equal(shouldApplyActiveViewId({
    kind: 'draft',
    viewId: 'view_draft_1234',
    sourceCount: 1,
    isOpen: true,
    epochMatches: true,
    originMatches: true,
  }), false);
  // Closed Butler or mismatched epoch/origin must NEVER overwrite activeViewId
  assert.equal(shouldApplyActiveViewId({
    kind: 'reply',
    viewId: 'view_closed_123',
    sourceCount: 2,
    isOpen: false,
    epochMatches: true,
    originMatches: true,
  }), false);
  assert.equal(shouldApplyActiveViewId({
    kind: 'reply',
    viewId: 'view_stale_1234',
    sourceCount: 2,
    isOpen: true,
    epochMatches: false,
    originMatches: true,
  }), false);
  assert.equal(shouldApplyActiveViewId({
    kind: 'reply',
    viewId: 'view_gw_123456',
    sourceCount: 2,
    isOpen: true,
    epochMatches: true,
    originMatches: false,
  }), false);
});

test('Phase 3 TDD: bounded error codes produce distinct actionable hints and text_too_long never blames images', () => {
  const codes = [
    'auth_required',
    'quota_exceeded',
    'timeout',
    'dsh_missing',
    'text_too_long',
    'context_too_long',
    'images_too_large',
    'payload_too_large',
    'bad_format',
    'unavailable',
    'busy',
    'network_error',
    'backgrounded',
    'gateway_changed',
  ] as const;
  const messages = new Map<string, string>();
  for (const code of codes) {
    const err = Object.assign(new Error('raw stderr should never leak'), { code });
    const formatted = formatButlerError(err);
    assert.ok(formatted.length > 0, `Empty message for ${code}`);
    assert.equal(formatted.includes('raw stderr'), false, `Leaked raw stderr for ${code}`);
    messages.set(code, formatted);
  }
  assert.equal(new Set(messages.values()).size, codes.length, 'Every bounded error code must map to a distinct hint');
  assert.equal(messages.get('text_too_long')!.includes('图片太大'), false);
  assert.equal(messages.get('context_too_long')!.includes('图片太大'), false);
  assert.ok(messages.get('images_too_large')!.includes('图片'));
  // Legacy uncoded custom error message (e.g. butler-ui.py vision error) is preserved
  assert.equal(formatButlerError(new Error('图片请求失败')), '图片请求失败');
});

test('Phase 3 TDD: ButlerDeliveryTracker enforces opId binding, pre-resolve receipts, LRU<=20, zero persistence, and wrong-session rejection', () => {
  const tracker = new ButlerDeliveryTracker('https://gw-1.local');
  const first = tracker.begin({
    gateway: 'https://gw-1.local',
    agent: 'codex',
    threadId: 'thread-c',
    title: '第六章核对',
    mode: 'idle',
    text: '请检查第六章',
    imageCount: 0,
  });
  assert.ok(first.opId.length >= 8);
  assert.equal(tracker.get(first.opId)?.phase, 'submitting');

  // Receipt arrives BEFORE send() resolves (accepted)
  first.observer.onUpdate({
    opId: first.opId,
    phase: 'accepted',
    gateway: 'https://gw-1.local',
    agent: 'codex',
    threadId: 'thread-c',
    updatedAt: Date.now(),
  });
  assert.equal(tracker.get(first.opId)?.phase, 'accepted');

  // Late non-terminal or wrong-session/wrong-gateway updates are ignored
  first.observer.onUpdate({
    opId: first.opId,
    phase: 'queued_local',
    gateway: 'https://gw-1.local',
    agent: 'codex',
    threadId: 'thread-c',
    updatedAt: Date.now() + 1,
  });
  assert.equal(tracker.get(first.opId)?.phase, 'accepted', 'Terminal accepted must not downgrade');

  const second = tracker.begin({
    gateway: 'https://gw-1.local',
    agent: 'claude',
    threadId: 'thread-c',
    scope: 'scope-1',
    title: 'Claude C',
    mode: 'idle',
    text: 'hi',
    imageCount: 0,
  });
  // Wrong gateway ignored
  second.observer.onUpdate({
    opId: second.opId,
    phase: 'accepted',
    gateway: 'https://gw-OTHER.local',
    agent: 'claude',
    threadId: 'thread-c',
    scope: 'scope-1',
    updatedAt: Date.now(),
  });
  assert.equal(tracker.get(second.opId)?.phase, 'submitting');
  // Wrong scope ignored
  second.observer.onUpdate({
    opId: second.opId,
    phase: 'accepted',
    gateway: 'https://gw-1.local',
    agent: 'claude',
    threadId: 'thread-c',
    scope: 'scope-OTHER',
    updatedAt: Date.now(),
  });
  assert.equal(tracker.get(second.opId)?.phase, 'submitting');
  // Matching scope accepted
  second.observer.onUpdate({
    opId: second.opId,
    phase: 'queued_local',
    gateway: 'https://gw-1.local',
    agent: 'claude',
    threadId: 'thread-c',
    scope: 'scope-1',
    updatedAt: Date.now(),
  });
  assert.equal(tracker.get(second.opId)?.phase, 'queued_local');

  // LRU <= 20 entries
  for (let i = 0; i < 25; i++) {
    const rec = tracker.begin({
      gateway: 'https://gw-1.local',
      agent: 'codex',
      threadId: `thread-${i}`,
      title: `Thread ${i}`,
      mode: 'idle',
      text: `msg ${i}`,
      imageCount: 0,
    });
    rec.observer.onUpdate({
      opId: rec.opId,
      phase: 'accepted',
      gateway: 'https://gw-1.local',
      agent: 'codex',
      threadId: `thread-${i}`,
      updatedAt: Date.now() + i,
    });
  }
  assert.ok(tracker.size <= 20, `Expected LRU <= 20, got ${tracker.size}`);

  // Gateway switch clears all in-memory records
  tracker.setGateway('https://gw-2.local');
  assert.equal(tracker.size, 0);
});

test('Phase 3 TDD: buildButlerPreviousHistory strictly excludes draft_prompt, delivery_receipt, and error lines', () => {
  const history = buildButlerPreviousHistory([
    { kind: 'user', mine: true, text: '列出活跃线程' },
    { kind: 'status_list', text: '1. 图表排版 2. 第六章核对' },
    { kind: 'draft_prompt', text: '拟好了，请核对会话和内容。' },
    { kind: 'delivery_receipt', text: '已向第六章核对发送：电脑已接收' },
    { kind: 'error', text: '管家思考超时', error: true },
    { kind: 'disambiguation', text: '请选择要查看哪一条：' },
    { kind: 'assistant', text: '普通助手回答' },
  ]);
  assert.deepEqual(history, [
    '用户: 列出活跃线程',
    '管家: 1. 图表排版 2. 第六章核对',
    '管家: 请选择要查看哪一条：',
    '管家: 普通助手回答',
  ]);
});

test('Phase 3 TDD: Da Fei Yu skin <-> persona sync, custom.defaultName, and mismatch detection', () => {
  assert.equal(COMPANION_SKINS.custom.defaultName, '管家');
  assert.ok(SKIN_PERSONA_PRESETS['da-fei-yu'].style.includes('大肥鱼'));
  assert.equal(SKIN_PERSONA_PRESETS['da-fei-yu'].style.includes('小璃'), false);
  assert.equal(SKIN_PERSONA_PRESETS['da-fei-yu'].style.includes('猫娘'), false);

  // Switching from default xiao-li preset -> da-fei-yu auto-syncs style
  const auto = resolveSkinSwitchStyle('da-fei-yu', BUTLER_ROLES[0]);
  assert.equal(auto.autoSynced, true);
  assert.equal(auto.nextStyle, SKIN_PERSONA_PRESETS['da-fei-yu'].style);
  assert.equal(auto.offerSyncFor, null);

  // Switching from empty style -> cloud-fox auto-syncs
  const emptyAuto = resolveSkinSwitchStyle('cloud-fox', '   ');
  assert.equal(emptyAuto.autoSynced, true);
  assert.equal(emptyAuto.nextStyle, SKIN_PERSONA_PRESETS['cloud-fox'].style);

  // Switching when user customized style -> preserves custom style untouched & offers sync pill
  const customTone = '我是冷静的半导体审稿助手，只列风险点';
  const preserved = resolveSkinSwitchStyle('da-fei-yu', customTone);
  assert.equal(preserved.autoSynced, false);
  assert.equal(preserved.nextStyle, customTone);
  assert.equal(preserved.offerSyncFor, 'da-fei-yu');

  // Upgraded 0.7.3 preference (da-fei-yu avatar with xiao-li preset style) is flagged as preset mismatch
  const upgraded = describePersonaCombo('da-fei-yu', BUTLER_ROLES[0]);
  assert.equal(upgraded.isPresetMismatch, true);
  assert.equal(upgraded.badgeText, '大肥鱼 · 小璃口吻');

  const synced = describePersonaCombo('da-fei-yu', SKIN_PERSONA_PRESETS['da-fei-yu'].style);
  assert.equal(synced.isPresetMismatch, false);
  assert.equal(synced.badgeText, '大肥鱼 · 大肥鱼口吻');

  const customCombo = describePersonaCombo('da-fei-yu', customTone);
  assert.equal(customCombo.isPresetMismatch, false);
  assert.equal(customCombo.badgeText, '大肥鱼 · 自定义口吻');
});

test('Phase 3 TDD: withChatDelivery emits queued_local (never accepted) when offline with matching opId', async () => {
  const storage = new Map<string, string>();
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return storage.size; },
    clear() { storage.clear(); },
    getItem(k: string) { return storage.get(k) ?? null; },
    key(i: number) { return [...storage.keys()][i] ?? null; },
    removeItem(k: string) { storage.delete(k); },
    setItem(k: string, v: string) { storage.set(k, v); },
  };
  try {
    const ref = { gateway: 'https://gw.local', provider: 'codex' as const, conversationId: 'thread-c' };
    const chat = {
      thread: { id: 'thread-c', agent: 'codex', ref, title: 'C', updatedAt: 0, state: 'idle' },
      messages: [], running: false, hasOlder: false, loadingOlder: false, loading: false,
      requests: [], capabilities: { send: true, queue: true, steer: true, stop: true, approve: true },
    } as ChatModel;
    let initialCalled = 0;
    const initial: ChatActions = {
      loadOlder() {}, stop() {}, answer() {},
      async send() { initialCalled++; return true; },
    };
    const wrapped = withChatDelivery(chat, initial, [], false);
    const updates: DeliveryUpdate[] = [];
    const opId = '11111111-1111-4111-8111-111111111111';
    await wrapped.actions.send('离线发给 C', 'idle', {
      opId,
      onUpdate: u => updates.push(u),
    });
    assert.equal(initialCalled, 0);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].opId, opId);
    assert.equal(updates[0].phase, 'queued_local');
    assert.equal(updates[0].threadId, 'thread-c');
    assert.equal(updates.some(u => u.phase === 'accepted'), false);
  } finally {
    if (prevStorage) (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});
