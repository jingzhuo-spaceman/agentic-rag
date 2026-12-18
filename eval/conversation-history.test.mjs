import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeTurns, persistedTurn } from '../frontend/src/conversation-history.ts';

test('only a sequenced result creates a persisted turn', () => {
  const answer = { status: 'generation_unavailable', sources: [], conversationId: 'existing' };
  assert.equal(persistedTurn(answer, 'question'), undefined);
  assert.equal(persistedTurn({ ...answer, turnSequence: 0 }, 'question'), undefined);
  assert.equal(persistedTurn({ ...answer, turnSequence: 2 }, 'question').sequence, 2);
});

test('merges pages and reconciles duplicate sequences in chronological order', () => {
  const turn = (sequence, question) => ({ sequence, question, createdAt: '', answer: null });
  assert.deepEqual(mergeTurns([turn(3, 'old'), turn(4, 'four')], [turn(2, 'two'), turn(3, 'fresh')]).map(({ sequence, question }) => [sequence, question]), [[2, 'two'], [3, 'fresh'], [4, 'four']]);
});
