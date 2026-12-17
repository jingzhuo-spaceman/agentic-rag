import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Evidence } from '../../src/integrations/models.ts';
import { ENGINEERING, type Source, type openStore } from './store.ts';

type Answerer = (question: string, evidence: readonly Evidence[]) =>
  Promise<{ answer: string; citations: string[] }>;

const insufficient = '现有资料缺少依据，无法确认。';
const sourcePath = (id: string) => `/api/sources/${id}`;
const withLink = (source: Source) => ({ ...source, url: sourcePath(source.id) });

export function createApp(store: Awaited<ReturnType<typeof openStore>>, answerer?: Answerer) {
  const app = new Hono();
  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.get('/api/search', async (c) => {
    const query = c.req.query('q')?.trim();
    if (!query || query.length > 500) return c.json({ error: '查询应为 1 至 500 个字符。' }, 400);
    return c.json({ sources: (await store.search(query, ENGINEERING)).map(withLink) });
  });
  app.get('/api/sources/:id', async (c) => {
    const source = await store.read(c.req.param('id'), ENGINEERING);
    if (!source) return c.notFound();
    return c.json(withLink(source));
  });
  app.post('/api/answers', bodyLimit({ maxSize: 4096 }), async (c) => {
    if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: '需要 application/json。' }, 415);
    }
    const body: unknown = await c.req.json().catch(() => null);
    const question = body && typeof body === 'object' && 'question' in body && typeof body.question === 'string'
      ? body.question.trim() : '';
    if (!question || question.length > 500) return c.json({ error: '问题应为 1 至 500 个字符。' }, 400);

    const matches = await store.search(question, ENGINEERING);
    if (matches.length === 0) return c.json({ status: 'insufficient', answer: insufficient, citations: [] });
    const fallback = () => c.json({ status: 'generation_unavailable', sources: matches.map(withLink) });
    if (!answerer) return fallback();

    const evidence = matches.map(({ id, section, text }, index) => ({
      id: String(index + 1), text: `${section}\n${text}`, sourceId: id,
    }));
    try {
      const result = await answerer(question, evidence.map(({ id, text }) => ({ id, text })));
      if (result.citations.length === 0) {
        return c.json({ status: 'insufficient', answer: insufficient, citations: [] });
      }
      const byId = new Map(evidence.map((item) => [item.id, item]));
      const citations = [...new Set(result.citations)].map((id) => {
        const item = byId.get(id);
        if (!item) throw new Error('Citation outside retrieved evidence');
        return { number: id, url: sourcePath(item.sourceId) };
      });
      return c.json({ status: 'answered', answer: result.answer, citations });
    } catch {
      return fallback();
    }
  });
  return app;
}
