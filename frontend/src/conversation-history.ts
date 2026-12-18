import type { Answer } from './shared.js';

export type ConversationTurn = { sequence: number; question: string; createdAt: string; answer: Answer | null };

export function persistedTurn(answer: Answer, question: string): ConversationTurn | undefined {
  if (!answer.conversationId || !Number.isInteger(answer.turnSequence) || (answer.turnSequence ?? 0) <= 0) return;
  return { sequence: answer.turnSequence as number, question, createdAt: new Date().toISOString(), answer };
}

export function mergeTurns(existing: ConversationTurn[], incoming: ConversationTurn[]): ConversationTurn[] {
  const turns = new Map(existing.map((turn) => [turn.sequence, turn]));
  incoming.forEach((turn) => turns.set(turn.sequence, turn));
  return [...turns.values()].sort((left, right) => left.sequence - right.sequence);
}
