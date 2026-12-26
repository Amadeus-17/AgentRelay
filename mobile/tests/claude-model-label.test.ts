import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeModelLabel, claudeModelPicker } from '../src/claude-model-label';

test('Claude composer retains version numbers even when the menu has only one member of a family', () => {
  assert.equal(claudeModelLabel('claude-opus-4-6', 'claude-opus-4-6'), 'Opus 4.6');
  assert.equal(claudeModelLabel('sonnet', 'Claude Sonnet 4.5'), 'Sonnet 4.5');
  assert.equal(claudeModelLabel('anthropic/claude-haiku-4-5', 'Claude Haiku 4.5'), 'Haiku 4.5');
});

test('Claude model picker keeps distinct versions and leaves default or custom labels meaningful', () => {
  const options = [
    { id: 'opus', label: 'Opus' },
    { id: 'claude-opus-4-6', label: 'claude-opus-4-6' },
    { id: 'claude-opus-4-7', label: 'Claude Opus 4.7' },
  ];
  assert.deepEqual(options.map(option => claudeModelLabel(option.id, option.label, options)), ['Opus', 'Opus 4.6', 'Opus 4.7']);
  assert.equal(claudeModelLabel('', '保持会话当前模型'), '当前');
  assert.equal(claudeModelLabel('', 'CLI 默认模型'), '默认');
  assert.equal(claudeModelLabel('custom', '自定义模型'), '自定义模型');
});

test('follow uses the live desktop label, while an explicit selection retains its ID', () => {
  const models = [{ id:'follow-desktop', label:'跟随桌面', resolvedModel:'claude-opus-5-6' },
    { id: 'claude-opus-5-5', label: 'Opus' }, { id:'claude-opus-5-6', label:'Opus 5.6' }];
  assert.equal(claudeModelPicker(models).selected, 'follow-desktop');
  assert.equal(claudeModelPicker(models).label, 'Opus 5.6');
  assert.equal(claudeModelPicker(models, 'claude-opus-5-5').following, false);
  assert.equal(claudeModelLabel('claude-opus-5-5', 'Opus'), 'Opus 5.5');
  assert.equal(claudeModelLabel('claude-haiku-4-5-20251001', 'Haiku'), 'Haiku 4.5');
  assert.equal(claudeModelLabel('claude-fable-5-2', 'Fable'), 'Fable 5.2');
  assert.equal(claudeModelPicker([{ id: 'opus', label: 'Opus' }]).selected, '');
});
