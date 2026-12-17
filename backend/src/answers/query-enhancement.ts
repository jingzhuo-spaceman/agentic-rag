import type { Source } from '../database/knowledge-store.ts';
import { errorCodes, versions } from '../retrieval/keywords.ts';
import { fusedRanks } from '../retrieval/retrieve.ts';

export type Rewrite = { query: string; stepBackQuery?: string; hydeDocument?: string };

export function normalizeQuery(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function enhancementHints(input: {
  question: string; rewrite: Rewrite; previousQueries: ReadonlySet<string>; allowHyde: boolean;
}): { stepBack?: string; hyde?: string } {
  if (errorCodes(input.question).length || versions(input.question).length) return {};
  const seen = new Set([...input.previousQueries, input.question, input.rewrite.query].map(normalizeQuery));

  function hint(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!text || text.length > maxLength || errorCodes(text).length || versions(text).length) return undefined;
    const key = normalizeQuery(text);
    if (seen.has(key)) return undefined;
    seen.add(key);
    return text;
  }

  const stepBack = hint(input.rewrite.stepBackQuery, 500);
  const hyde = input.allowHyde ? hint(input.rewrite.hydeDocument, 800) : undefined;
  return { ...(stepBack ? { stepBack } : {}), ...(hyde ? { hyde } : {}) };
}

export function mergeRewrite(direct: Source[], previous: Source[], auxiliary: Source[][]) {
  const limit = 5;
  const preferred = new Map<string, Source>();
  for (let i = 0; i < Math.max(direct.length, previous.length); i++) {
    if (direct[i]) preferred.set(direct[i].id, direct[i]);
    if (previous[i]) preferred.set(previous[i].id, previous[i]);
  }
  if (!auxiliary.some((list) => list.some(({ id }) => !preferred.has(id)))) {
    return [...preferred.values()].slice(0, limit);
  }

  const sources = new Map(auxiliary.flat().map((source) => [source.id, source]));
  for (const [id, source] of preferred) sources.set(id, source);
  const ranked = fusedRanks([direct, previous, ...auxiliary].map((list, i) => ({
    ids: list.map(({ id }) => id), weight: i < 2 ? 1 : 0.5,
  })));
  const reserved = [direct[0]?.id, previous[0]?.id].filter((id) => id !== undefined);
  const selected = [...new Set([...reserved, ...ranked])].slice(0, limit);
  // Give novel evidence one slot when lower-weight hints cannot otherwise reach the context.
  if (selected.every((id) => preferred.has(id))) {
    const novel = ranked.find((id) => !preferred.has(id));
    if (novel !== undefined) selected[selected.length - 1] = novel;
  }
  return selected.map((id) => sources.get(id)!);
}

export async function optionalLookup<T>(signal: AbortSignal, lookup: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  signal.throwIfAborted();
  const controller = new AbortController();
  let onAbort = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interrupted = new Promise<undefined>((resolve, reject) => {
    onAbort = () => { controller.abort(signal.reason); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 1_500);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => lookup(controller.signal)).catch(() => undefined), interrupted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}
