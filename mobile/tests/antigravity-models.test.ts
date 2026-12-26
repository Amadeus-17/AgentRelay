import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { groupAntigravityModels, useAntigravityModelSettings } from '../src/antigravity-models';
import { ModelSheet } from '../src/ui/ModelSheet';
import { NewClaude } from '../src/ui/ClaudeView';

const models = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'claude-opus-5-5', 'claude-sonnet-5-5']
  .flatMap(base => ['high', 'low', 'medium', ...(/neon|helium|hydrogen/.test(base) ? ['xhigh'] : [])]
    .map(level => ({ id: base + '-' + level, label: base + '-' + level })));

test('all 21 native variants round trip, retaining standalone models and label-only levels', () => {
  const groups = groupAntigravityModels([...models, { id: 'future', label: 'Future' },
    { id: 'a', label: 'Experimental (Low)' }, { id: 'b', label: 'Experimental (High)' }]);
  assert.equal(groups.length, 8);
  assert.equal(groups.flatMap(g => g.variants).length, 24);
  assert.deepEqual(groups[0].variants.map(v => v.effort), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(groups[4].label, 'Claude Opus 5.5');
  assert.equal(groups[0].label, 'Gemini Neon');
});

test('switches by native ID and falls back to high for unsupported xhigh', () => {
  let id = 'gemini-4-neon-xhigh';
  const settings = useAntigravityModelSettings(models, id, value => { id = value; })!;
  assert.equal(settings.effortLabel, '极高');
  settings.selectModel(settings.models[1].value);
  assert.equal(id, 'gemini-4-carbon-high');
  settings.selectEffort('medium');
  assert.equal(id, 'gemini-4-neon-medium');
  const single = useAntigravityModelSettings(models.slice(0, 1), models[0].id, () => {})!;
  const html = renderToStaticMarkup(createElement(ModelSheet, { settings: single, focus: 'model', onChanged() {}, onClose() {} }));
  assert.doesNotMatch(html, /dd-effort-options/);
});

test('Claude directory card and localized effort segments', () => {
  const html = renderToStaticMarkup(createElement(NewClaude, {
    origin: 'test', status: { projects: [{ id: 'p', wslPath: '/work' }], efforts: ['low', 'medium', 'high', 'xhigh'] } as any,
    onSent() {}, children(chat, _, intro) {
      assert.deepEqual(chat.modelSettings?.efforts.slice(1).map(v => v.label), ['轻度', '中', '高', '极高']);
      return intro;
    },
  }));
  assert.match(html, /dd-new-chat/);
  assert.match(html, /选择工作目录/);
  assert.doesNotMatch(html, /<select/);
});
