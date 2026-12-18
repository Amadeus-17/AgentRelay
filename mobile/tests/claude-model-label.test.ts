import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeModelLabel } from '../src/claude-model-label';

test('Claude composer shows short family names for aliases and observed model IDs', () => {
  assert.equal(claudeModelLabel('claude-opus-4-6', 'claude-opus-4-6'), 'Opus');
  assert.equal(claudeModelLabel('sonnet', 'Claude Sonnet 4.5'), 'Sonnet');
  assert.equal(claudeModelLabel('anthropic/claude-haiku-4-5', 'Claude Haiku 4.5'), 'Haiku');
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
