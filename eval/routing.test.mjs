import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { samples } from '../backend/fixtures/demo-documents.ts';
import { classifyIntent } from '../backend/src/retrieval/intent.ts';
import { acceptance, dev, routingAcceptance, routingDev } from './cases.mjs';
import { summarizeRouting } from './routing.mjs';
import { assessRouting, run } from './run.mjs';

const source = (item) => ({ title: item.title, section: item.section, library: item.library, url: '/evidence' });
const body = (item, agent) => ({ status: 'answered', answer: '', sources: [source(item)], citations: [{ url: '/evidence' }], agent });

test('routing cases exercise semantic and comparison intents with published demo evidence', () => {
  for (const suite of [routingDev, routingAcceptance]) {
    const answerableCases = suite.filter((item) => item.kind === 'answerable');
    assert.deepEqual(new Set(answerableCases.map(({ question }) => classifyIntent(question))), new Set(['semantic', 'comparison']));
    for (const item of answerableCases) {
      const latest = samples.find(({ title, library }) => title === item.title && library === item.library)?.versions.at(-1);
      assert.ok(latest?.includes(item.section), item.id);
      assert.ok(item.required.every((term) => latest.includes(term)), item.id);
    }
  }
});

test('routing metrics use only paired, non-degraded hybrid first searches', () => {
  const item = dev[0];
  const distractor = { title: 'other', section: 'other', library: item.library };
  const firstSearch = { retrieval: { mode: 'hybrid', degraded: false }, sources: [distractor, source(item)] };
  const control = assessRouting(item, body(item, { firstSearch }), false, true);
  const treatment = assessRouting(item, body(item, { intent: 'exact', firstSearch }), true, true);
  const degraded = assessRouting(item, body(item, { intent: 'semantic', firstSearch: {
    ...firstSearch, retrieval: { mode: 'keyword', degraded: true } } }), true, true);
  const missing = assessRouting(item, body(item, { intent: 'comparison', firstSearch: { sources: [] } }), true, true);
  const keyword = assessRouting(item, body(item, { intent: 'semantic', firstSearch: {
    ...firstSearch, retrieval: { mode: 'keyword', degraded: false } } }), true, true);
  const rows = [treatment, degraded, missing, keyword].map((result) => ({ kind: item.kind,
    control: { ...control, elapsedMs: 10 }, treatment: { ...result, elapsedMs: 20 } }));
  const summary = summarizeRouting(rows);
  assert.deepEqual(summary.byIntent.exact, { pairs: 1, control: { hitAt5: 1, mrrAt5: 0.5 }, treatment: { hitAt5: 1, mrrAt5: 0.5 } });
  assert.equal(summary.byIntent.semantic, undefined);
  assert.equal(summary.treatment.degraded, 1);
  assert.equal(summary.treatment.nonHybrid, 1);
  assert.equal(summary.treatment.missingMetadata, 1);
});

test('paired runner uses separate sessions and checks filtered and unfiltered permission searches', async (t) => {
  const seen = [];
  async function start(treatment) {
    const server = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      const url = new URL(req.url, 'http://localhost');
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/api/session') {
        const { username } = JSON.parse(text);
        res.setHeader('set-cookie', `rag_session=${treatment ? 't' : 'c'}-${username}; Path=/`);
        return res.end('{}');
      }
      if (url.pathname === '/api/search') return res.end(JSON.stringify({ sources: [], retrieval: { mode: url.searchParams.get('mode'), degraded: false } }));
      const payload = JSON.parse(text);
      seen.push({ treatment, cookie: req.headers.cookie, ...payload });
      const item = [...acceptance, ...routingAcceptance].find((entry) => entry.question === payload.question);
      const restricted = req.headers.cookie.endsWith('member');
      const agent = { searches: restricted && payload.library ? 0 : 1, ...(treatment ? { intent: classifyIntent(payload.question) } : {}) };
      if (!restricted || !payload.library) agent.firstSearch = { retrieval: { mode: 'hybrid', degraded: false }, sources: restricted
        ? [{ title: 'leak', section: 'x', library: 'engineering' }] : item.kind === 'answerable' ? [source(item)] : [] };
      const sources = restricted ? [] : item.kind === 'answerable' ? [source(item)] : [];
      res.end(JSON.stringify({ status: item.kind === 'answerable' ? 'answered' : 'insufficient', answer: '', sources,
        citations: sources.map(({ url }) => ({ url })), agent }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  }
  const base = await start(false);
  const routingBase = await start(true);
  const report = await run({ base, routingBase, suite: 'acceptance' });
  assert.equal(report.routing.pairs, 38);
  assert.equal(report.routing.control.noScopeCandidates, 5);
  assert.equal(report.routing.firstLeaks, 10);
  assert.equal(report.routing.finalLeaks, 0);
  assert.equal(report.routing.byIntent.semantic.pairs, 1);
  assert.equal(report.routing.byIntent.comparison.pairs, 1);
  assert.equal(seen.length, 76);
  assert.ok(seen.every((entry) => entry.strategy === 'agent' && entry.cookie.startsWith(`rag_session=${entry.treatment ? 't' : 'c'}-`)));
  assert.equal(seen.filter((entry) => entry.cookie.endsWith('member') && !entry.library).length, 10);
});
