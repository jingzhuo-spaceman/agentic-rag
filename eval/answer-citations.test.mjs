import assert from 'node:assert/strict';
import test from 'node:test';
import { answerCitationParts } from '../frontend/src/answer-citations.ts';

test('recognizes numeric citations and model evidence labels without changing answer text', () => {
  const answer = '第一条[1]、第二条（证据 2）、第三条【3】、第四条(证据 4)。';
  const links = new Map(['1', '2', '3', '4'].map((number) => [number, `/api/sources/${number}`]));
  const parts = answerCitationParts(answer, links);
  assert.deepEqual(parts.flatMap(({ number }) => number ?? []), ['1', '2', '3', '4']);
  assert.equal(parts.map(({ text }) => text).join(''), answer);
});

test('leaves unknown numbers and prose as text instead of guessing an original', () => {
  const answer = '额度是 6 天，另有说明[6]，请看（证据 2）。';
  const parts = answerCitationParts(answer, new Map([['2', '/api/sources/selected']]));
  assert.deepEqual(parts, [
    { text: '额度是 6 天，另有说明[6]，请看' },
    { text: '（证据 2）', number: '2' },
    { text: '。' },
  ]);
});
