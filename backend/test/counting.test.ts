import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countArticles, countTarget } from '../src/answers/counting.ts';

test('recognizes count questions and extracts the document phrase', () => {
  assert.equal(countTarget('请问劳动法有几条？'), '劳动法');
  assert.equal(countTarget('劳动法条文数量是多少'), '劳动法');
  assert.equal(countTarget('劳动法怎么申请？'), undefined);
});

test('counts Chinese article headings once and validates continuity', () => {
  const result = countArticles([
    { text: '第一条 这是第一条。' },
    { text: '第二条 这是第二条。' },
    { text: '第二条 这是重叠分块。' },
    { text: '第三条：这是第三条。' },
  ]);
  assert.deepEqual(result.numbers, [1, 2, 3]);
  assert.equal(result.complete, true);
});

test('rejects a non-contiguous article sequence', () => {
  const result = countArticles([{ text: '第一条 内容' }, { text: '第三条 内容' }]);
  assert.deepEqual(result.numbers, [1, 3]);
  assert.equal(result.complete, false);
});
