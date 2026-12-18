import type { Source } from '../database/knowledge-store.ts';
import type { ClarificationField } from '../integrations/models.ts';
import { errorCodes, versions } from '../retrieval/keywords.ts';

export type Task = { id: string; target: string; kind: 'version' | 'code' | 'literal' | 'subtask' };
export type ConversationMemory = { topic: string; awaiting?: ClarificationField; clarification?: string; priorTopic?: string };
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

const refersBack = /^(?:那(?:么|如果|这个|那个|它|第|\s|v|版本)|那.+呢[？?]?$|这些(?:呢|怎么|如何)|(?:这个|那个|它)(?:呢|是|怎么|如何|\s)|(?:接着|然后)呢|(?:把|将)?(?:上面|刚才|前面)(?:的|那|提到)|what about\b|and\s+v\d|how about\b)/i;
const formatOnly = /^(?:(?:请|可以|能否|能不能|能|帮我|用|以|做成|整理成|输出成|生成)[\s]*)+(?:一个|一份)?\s*(?:PPT|幻灯片|表格|要点|清单|列表)(?:\s*(?:展示|呈现|说明|总结|输出))?[\s吗么吧。？?！!]*$/i;
export const isContextDependentQuestion = (text: string) => refersBack.test(text) || formatOnly.test(text);

export function resolveQuestion(question: string, memory?: ConversationMemory): string | undefined {
  const text = question.trim();
  const followup = isContextDependentQuestion(text);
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
  return { topic: topic.length <= 360 ? topic : `${topic.slice(0, 179)} ${topic.slice(-180)}`, awaiting };
}
