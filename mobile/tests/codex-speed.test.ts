import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexSpeed, offersFast } from '../../gateway/src/shared/codex-speed';
import { codexModelView, parseCodexModels } from '../src/codex-models';

test('codexSpeed and offersFast normalize native serviceTiers and legacy additionalSpeedTiers', () => {
  assert.equal(codexSpeed('priority'), 'priority');
  assert.equal(codexSpeed('fast'), 'priority');
  assert.equal(codexSpeed('default'), 'default');
  assert.equal(codexSpeed('unknown'), undefined);

  assert.equal(offersFast({ serviceTiers: [{ id: 'priority' }] }), true);
  assert.equal(offersFast({ serviceTiers: [{ id: 'priority', locked: true }] }), false);
  assert.equal(offersFast({ additionalSpeedTiers: ['fast'] }), true);
  assert.equal(offersFast({ hidden: true, serviceTiers: [{ id: 'priority' }] }), false);
});

test('codexModelView exposes serviceTierForTurn only when gateway supports turnSpeedControl and model offers fast', () => {
  const models = parseCodexModels({
    complete: true,
    nextCursor: null,
    generation: 'g1',
    fetchedAt: Date.now(),
    turnSpeedControl: true,
    data: [
      { id: 'gpt-5-fast', model: 'gpt-5-fast', displayName: 'GPT-5 Fast', serviceTiers: [{ id: 'priority' }] },
      { id: 'gpt-5-std', model: 'gpt-5-std', displayName: 'GPT-5 Std', serviceTiers: [{ id: 'default' }] },
    ],
  });
  const fastView = codexModelView(models, { model: 'gpt-5-fast', effort: '', speed: 'priority' });
  assert.equal(fastView.canSetSpeed, true);
  assert.equal(fastView.speed, 'priority');
  assert.equal(fastView.speedLabel, '快速');
  assert.deepEqual(fastView.turnOverrides, { model: 'gpt-5-fast', serviceTierForTurn: 'priority' });

  const stdView = codexModelView(models, { model: 'gpt-5-std', effort: '', speed: 'priority' });
  assert.equal(stdView.canSetSpeed, false);
  assert.equal(stdView.speed, undefined);
  assert.deepEqual(stdView.turnOverrides, { model: 'gpt-5-std' });
});
