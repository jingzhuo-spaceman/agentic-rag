import { errorCodes, versions } from './keywords.ts';

export const retrievalProfiles = {
  exact: { keywordWeight: 0.8, vectorWeight: 0.2, keywordLimit: 15, vectorLimit: 10 },
  comparison: { keywordWeight: 0.5, vectorWeight: 0.5, keywordLimit: 20, vectorLimit: 20 },
  semantic: { keywordWeight: 0.3, vectorWeight: 0.7, keywordLimit: 12, vectorLimit: 20 },
  balanced: { keywordWeight: 0.5, vectorWeight: 0.5, keywordLimit: 15, vectorLimit: 15 },
} as const;

export type RetrievalIntent = keyof typeof retrievalProfiles;

export function classifyIntent(question: string): RetrievalIntent {
  const text = question.normalize('NFKC').trim();
  if (errorCodes(text).length) return 'exact';
  if (/^(?:请(?:帮我)?\s*)?比较|对比|区别|差异|异同|相比|(?:和|与|及|、).{0,30}分别|\b(?:compare|comparison|versus|vs|differences?|differ)\b/i.test(text)) {
    return 'comparison';
  }
  if (versions(text).length) return 'exact';
  if (/为什么|为何|原因|原理|机制|如何理解|是什么意思|什么是|有何作用|\b(?:why|what is|what does .+ mean|how does .+ work|explain|meaning)\b/i.test(text)) {
    return 'semantic';
  }
  return 'balanced';
}
