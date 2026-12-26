import assert from 'node:assert/strict';
import test from 'node:test';
import { projectThreads } from '../src/codex-threads';

test('projectThreads compacts long multiline previews and preserves short names', () => {
  const preview = '  Review\n\n  this\t' + 'x'.repeat(5000);
  const [unnamed, named] = projectThreads([
    { id: 'unnamed', preview },
    { id: 'named', name: 'Release notes', preview },
  ]);

  assert.equal(unnamed.name, 'Review this ' + 'x'.repeat(108) + '…');
  assert.equal(named.name, 'Release notes');
});
