import type { Source } from '../database/knowledge-store.ts';
import type { ClarificationField } from '../integrations/models.ts';
import { errorCodes, versions } from '../retrieval/keywords.ts';

export type Task = { id: string; target: string; kind: 'version' | 'code' | 'literal' | 'subtask' };
export type ConversationMemory = { topic: string; awaiting?: ClarificationField };
export const maxTasks = 3;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const targets = (text: string) => {
  const split = (value: string) => value.split(/\s*(?:和|与|及|、|\band\b|\bvs\.?\b|\bversus\b)\s*/i)
    .map((part) => part.trim()).filter(Boolean);
  const pairs = /(?:^|[，。？！])(?:请问|请比较|比较|请对比|对比)?\s*([^，。？！?]{2,55}?)(?:分别|的区别|的差异)/u.exec(text)?.[1];
  if (pairs) return split(pairs);
  const quoted = Array.from(text.matchAll(/[“「"]([^”」"]{1,40})[”」"]/g), ([, name]) => name);
  return /对比|比较|区别|\b(?:compare|versus|vs)\b/i.test(text) ? quoted : [];
};

export function requiredTasks(question: string): Task[] {
  const versionTargets = versions(question);
  const codeTargets = errorCodes(question);
  if (versionTargets.length > 1 && codeTargets.length > 1) {
    return versionTargets.flatMap((version) => codeTargets.map((code) => ({
      id: `v${version}-${code}`, target: `${code.toUpperCase()} v${version}`, kind: 'literal' as const,
    })));
  }
  const labels = targets(question);
  if (versionTargets.length > 1) return versionTargets.map((version, i) => ({ id: `t${i + 1}`, target: `v${version}`, kind: 'version' }));
  if (codeTargets.length > 1) return codeTargets.map((code, i) => ({ id: `t${i + 1}`, target: code.toUpperCase(), kind: 'code' }));
  const unique = [...new Set(labels)];
  return unique.length < 2 ? [] : unique.map((target, i) => ({ id: `t${i + 1}`, target, kind: 'literal' }));
}

export function matchesTask(task: Task, text: string) {
  if (task.kind === 'version') return versions(text).includes(task.target.slice(1));
  if (task.kind === 'code') return errorCodes(text).includes(task.target.toLowerCase());
  return normalize(text).includes(normalize(task.target));
}

export function describes(source: Source) { return `${source.title}\n${source.section}\n${source.text}`; }

export function resolveQuestion(question: string, memory?: ConversationMemory): string | undefined {
  const text = question.trim();
  const followup = /^(?:那(?:么|如果|这个|那个|它|第|\s|v|版本)|那.+呢[？?]?$|这个呢|那个呢|它呢|接着呢|然后呢|what about\b|and\s+v\d|how about\b)/i.test(text);
  const reply = !!memory?.awaiting && text.length <= 40 && !/[?？\n]/.test(text) &&
    !/^(?:怎么|如何|什么|为什么|请问|where\b|what\b|how\b|when\b)/i.test(text);
  if (!followup && !reply) return text;
  if (!memory?.topic) return;
  const topic = versions(text).length > 0 && versions(memory.topic).length > 0
    ? memory.topic.replace(/\bv\s*\d+(?:\.\d+)*(?![\w.])|版本\s*\d+(?:\.\d+)*|第\s*\d+(?:\.\d+)*\s*版/gi, '').trim()
    : memory.topic;
  return `${topic}\n${text}`;
}

export function remember(question: string, awaiting?: ClarificationField): ConversationMemory {
  // Only use user-supplied text; neither model output nor search evidence becomes memory.
  const topic = question.replace(/\s+/g, ' ').trim();
  return { topic: topic.length <= 180 ? topic : '', awaiting };
}
