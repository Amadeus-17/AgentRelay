import assert from 'node:assert/strict';
import test from 'node:test';
import { codexModelScope, codexModelView, effectiveThreadSettings, parseCodexModels, savedCodexSelection, threadModelSettings } from '../src/codex-models.ts';

const catalog = {
  complete: true, nextCursor: null, generation: 'test', fetchedAt: 0,
  data: [
    {
      id: 'standard-id', model: 'standard', displayName: 'Standard', isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      defaultReasoningEffort: 'low',
    },
    {
      id: 'precise-id', model: 'precise', displayName: 'Precise',
      supportedReasoningEfforts: [{ reasoningEffort: 'none' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'xhigh' }, null],
    },
    { id: 'hidden', model: 'hidden', hidden: true },
    { id: 'legacy-id' },
    null,
  ],
};
const models = parseCodexModels(catalog);
const desktop = { model: 'standard-id', effort: 'high', provider: null };
const inherit = { model: '', effort: '' };

test('only accepts complete snapshots and returns actual visible models and efforts', () => {
  assert.throws(() => parseCodexModels({ ...catalog, nextCursor: 'remaining' }), /不完整/);
  const view = codexModelView(models, inherit, desktop);
  assert.deepEqual(view.models.map(option => option.value), ['', 'standard', 'precise', 'legacy-id']);
  assert.deepEqual(view.efforts.map(option => option.value), ['', 'low', 'high']);
  assert.deepEqual(codexModelView(models, { model: 'precise', effort: '' }, desktop).efforts.map(option => option.value),
    ['', 'none', 'xhigh']);
});

test('following Desktop sends no overrides and shows native metadata', () => {
  const view = codexModelView(models, inherit, desktop);
  assert.equal(view.modelLabel, 'standard');
  assert.equal(view.effortLabel, '推理 高');
  assert.equal(view.models[0].label, '跟随桌面 · standard');
  assert.equal(view.efforts[0].label, '跟随桌面 · 高');
  assert.deepEqual(view.turnOverrides, {});
  assert.deepEqual(codexModelView(models, inherit).turnOverrides, {});
  assert.deepEqual(codexModelView(models, inherit).efforts.map(option => option.value), ['']);
});

test('sends native values for explicitly selected settings only', () => {
  const view = codexModelView(models, { model: 'precise-id', effort: 'xhigh' }, desktop);
  assert.equal(view.modelLabel, 'precise');
  assert.equal(view.effortLabel, '推理 极高');
  assert.deepEqual(view.turnOverrides, { model: 'precise', effort: 'xhigh' });
  assert.deepEqual(codexModelView(models, { model: '', effort: 'low' }, desktop).turnOverrides, { effort: 'low' });
  assert.deepEqual(codexModelView(models, { model: 'precise', effort: 'none' }, desktop).turnOverrides,
    { model: 'precise', effort: 'none' });
});

test('unknown inherited model allows only reasoning levels common to every possible model', () => {
  const compatible = parseCodexModels({ ...catalog, data: [
    { model: 'small', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
    { model: 'large', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
  ] });
  const view = codexModelView(compatible, { model: '', effort: 'medium' });
  assert.deepEqual(view.efforts.map(o => o.value), ['', 'medium']);
  assert.deepEqual(view.turnOverrides, { effort: 'medium' });
  assert.equal(view.effortHint, undefined);
  assert.deepEqual(codexModelView(compatible, { model: '', effort: 'high' }).turnOverrides, {});
  assert.match(codexModelView(models, inherit).effortHint, /先选一个模型/);
  assert.match(codexModelView(models, { model: 'legacy-id', effort: '' }).effortHint, /没有提供/);
});

test('unknown inherited controls stay distinct even when the catalog advertises defaults', () => {
  const view = codexModelView(models, inherit);
  assert.equal(view.modelLabel, '模型·跟随桌面');
  assert.equal(view.effortLabel, '推理·跟随桌面');
  const custom = codexModelView([], inherit, { model: 'gpt-6.2-sol', effort: 'high' });
  assert.equal(custom.modelLabel, 'gpt-6.2-sol');
  assert.equal(custom.effortLabel, '推理 高');
  assert.equal(codexModelView(models, { model: 'precise', effort: '' }, desktop).effortLabel, '推理·跟随桌面');
});

test('only matching thread metadata and confirmed inheritance can label the controls', () => {
  const defaults = { model: 'standard', effort: 'high' };
  const response = { thread: { id: 'A', cwd: 'D:/work' }, model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' };
  assert.equal(threadModelSettings(response, 'B'), undefined);
  assert.deepEqual(threadModelSettings(response, 'A'), { model: 'gpt-6.2-sol', effort: 'xhigh', cwd: 'D:/work' });
  const missing = threadModelSettings({ thread: { id: 'A' } }, 'A');
  assert.equal(effectiveThreadSettings(missing, defaults).model, undefined);
  assert.equal(effectiveThreadSettings(missing, defaults).effort, undefined);
  const mixed = threadModelSettings({ thread: { id: 'A', model: 'pinned', reasoningEffort: null } }, 'A');
  assert.deepEqual(effectiveThreadSettings(mixed, defaults), { model: 'pinned', effort: 'high' });
});

test('invalid and incompatible choices cannot become turn overrides', () => {
  assert.deepEqual(codexModelView(models, { model: 'precise', effort: 'high' }, desktop).turnOverrides, { model: 'precise' });
  assert.deepEqual(codexModelView(models, { model: 'missing', effort: 'high' }, desktop).turnOverrides, {});
  assert.deepEqual(codexModelView(models, { model: 'hidden', effort: '' }, desktop).turnOverrides, {});
});

test('scope is stable across rerenders and isolated by conversation and gateway', () => {
  const scope = codexModelScope('https://test.invalid', 'thread-a');
  assert.equal(codexModelScope('https://test.invalid', 'thread-a'), scope);
  assert.notEqual(codexModelScope('https://test.invalid', 'thread-b'), scope);
  assert.notEqual(codexModelScope('https://other.invalid', 'thread-a'), scope);
  assert.notEqual(codexModelScope('one, two', 'three'), codexModelScope('one', 'two, three'));
});

const id = 'thread-1';
const astra = 'gpt-6.3-astra';
const newModels = parseCodexModels({ ...catalog, data: [
  { model: astra, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'ultra' },
      { reasoningEffort: 'future-tier' }, { reasoningEffort: 'persistent' }] },
  { model: 'normal', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  { model: 'limited', supportedReasoningEfforts: [{ reasoningEffort: 'persistent', isLocked: true }] },
  { model: 'locked', locked: true, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] },
] });

test('persistent is model-specific, localized, and unavailable when locked', () => {
  const level = (model, effort = 'persistent') => codexModelView(newModels, { model, effort });
  const view = level(astra);
  assert.equal(view.effortLabel, '持续模式');
  assert.deepEqual(view.turnOverrides, { model: astra, effort: 'persistent' });
  for (const model of ['normal', 'limited', 'locked', '']) {
    assert.equal(level(model).persistent, false);
    assert.ok(!level(model).efforts.some(option => option.value === 'persistent'));
    assert.equal(level(model).turnOverrides.effort, undefined);
  }
  assert.deepEqual(level(astra, 'future-tier').turnOverrides, { model: astra, effort: 'future-tier' });
  assert.deepEqual(level(astra, 'invented').turnOverrides, { model: astra });
});

test('current Desktop effort and next explicit override are independent', () => {
  const native = { model: astra, effort: 'persistent' };
  const followed = codexModelView(newModels, inherit, native);
  assert.equal(followed.persistent, true);
  assert.deepEqual(followed.turnOverrides, {});
  const exit = codexModelView(newModels, { model: '', effort: 'high' }, native);
  assert.equal(exit.persistent, false);
  assert.equal(exit.desktopEffort, 'persistent');
  assert.deepEqual(exit.turnOverrides, { effort: 'high' });
  const start = codexModelView(newModels, { model: '', effort: 'persistent' }, { ...native, effort: 'high' });
  assert.deepEqual(start.turnOverrides, { model: astra, effort: 'persistent' });
  assert.equal(start.previousEffort.value, 'high');
  assert.equal(threadModelSettings({ thread: { id, reasoningEffort: 'high' },
    collaborationMode: { settings: { reasoning_effort: 'persistent' } } }, id).effort, 'persistent');
});

test('unsent chats never make persistent the default for another task', () => {
  const selection = { model: astra, effort: 'persistent', previousEffort: 'high' };
  assert.deepEqual(savedCodexSelection(selection, true), { model: astra, effort: 'high' });
  assert.deepEqual(savedCodexSelection({ model: astra, effort: 'persistent' }, true), { model: astra, effort: '' });
  assert.deepEqual(savedCodexSelection(selection, false), selection);
});
