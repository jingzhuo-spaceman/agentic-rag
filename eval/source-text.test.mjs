import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { literalMatchParts } from '../frontend/src/source-text.ts';

test('highlights exact occurrences while preserving original case and text', () => {
  assert.deepEqual(literalMatchParts('请查 E102，再查 e102。', ' e102 '), [
    { text: '请查 ' }, { text: 'E102', match: true }, { text: '，再查 ' },
    { text: 'e102', match: true }, { text: '。' },
  ]);
});

test('handles Chinese and punctuation literally; never fabricates a semantic match', () => {
  assert.deepEqual(literalMatchParts('[年假]+', '[年假]+'), [{ text: '[年假]+', match: true }]);
  for (const query of ['', '休假', '.']) {
    assert.deepEqual(literalMatchParts('年假规定', query), [{ text: '年假规定' }]);
  }
});
