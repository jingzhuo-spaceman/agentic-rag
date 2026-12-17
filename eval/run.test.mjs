import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { samples } from '../backend/fixtures/demo-documents.ts';
import { dev, acceptance } from './cases.mjs';
import { assessAnswer, assessSearch, run, summarizeAnswers } from './run.mjs';

test('case inventory and expected evidence agree with latest fixtures', () => {
  assert.equal(dev.length, 12);
  assert.deepEqual(Object.fromEntries(['answerable', 'no-answer', 'permission'].map((kind) =>
    [kind, acceptance.filter((item) => item.kind === kind).length])), { answerable: 20, 'no-answer': 5, permission: 5 });
  assert.equal(new Set([...dev, ...acceptance].map((item) => item.id)).size, 42);
  for (const item of [...dev, ...acceptance].filter((entry) => entry.kind === 'answerable')) {
    const sample = samples.find((entry) => entry.title === item.title && entry.library === item.library);
    assert.ok(sample, item.id);
    const latest = sample.versions.at(-1);
    assert.ok(latest.includes(item.section), item.id);
    for (const text of item.required) assert.ok(latest.includes(text), `${item.id}: ${text}`);
  }
});

test('final evidence, citations, retries and retrieval health are measured separately', () => {
  const item = dev[0];
  const target = { title: item.title, library: item.library, section: item.section, url: '/target' };
  const other = { ...target, title: 'other', url: '/other' };
  const response = { status: 'answered', answer: item.required[0], sources: [other, target], citations: [{ url: '/target' }],
    retrieval: { mode: 'hybrid', degraded: false }, agent: { searches: 2, intent: 'balanced', firstSearch: { sources: [] } } };
  const good = assessAnswer(item, response);
  assert.equal(good.evidenceHit5, true);
  assert.equal(good.expectedTermsAndCitation, true);
  assert.equal(assessAnswer(item, { ...response, sources: [other, other, other, other, other, target] }).evidenceHit5, false);
  assert.equal(assessAnswer(item, { ...response, citations: [{ url: '/missing' }] }).citationsValid, false);
  assert.equal(assessAnswer(item, { ...response, citations: [] }).citationsValid, false);
  assert.equal(assessAnswer(item, { ...response, retrieval: { mode: 'keyword', degraded: true } }).retrieval, 'degraded');
  assert.equal(assessAnswer(item, { ...response, retrieval: { mode: 'keyword', degraded: false } }).retrieval, 'keyword');
  assert.equal(assessAnswer(item, { ...response, retrieval: undefined }).retrieval, 'unknown');
  const denied = assessAnswer(acceptance[25], { status: 'answered', sources: [target], citations: [] });
  assert.equal(denied.permissionLeak, true);
  assert.equal(denied.unsupportedAnswer, true);
  const summary = summarizeAnswers([{ ...good, elapsedMs: 10 }, { ...good, retrieval: 'degraded', elapsedMs: 100 }, { error: 'failure', elapsedMs: 500 }]);
  assert.equal(summary.overall.retryEvidenceHit5, 2);
  assert.equal(summary.overall.retryEvidenceTotal, 2);
  assert.equal(summary.overall.p50Ms, 10);
  assert.equal(summary.overall.p95Ms, 100);
  assert.equal(summary.overall.errors, 1);
  assert.equal(summary.byRetrieval.hybrid.successful, 1);
  assert.equal(summary.byRetrieval.degraded.successful, 1);
});

test('paired comparison logs into each server and retains agent metadata', async (t) => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/session') {
      res.setHeader('set-cookie', `rag_session=${JSON.parse(text).username}; Path=/`);
      res.end('{}');
    } else if (url.pathname === '/api/search') {
      res.end(JSON.stringify({ sources: [], retrieval: { mode: url.searchParams.get('mode'), degraded: false } }));
    } else {
      seen.push({ cookie: req.headers.cookie, ...JSON.parse(text) });
      res.end(JSON.stringify({ status: 'insufficient', sources: [], citations: [], retrieval: { mode: 'hybrid', degraded: false },
        agent: { searches: 2, intent: 'balanced', firstSearch: { sources: [] } } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const report = await run({ base, compareBase: base, suite: 'acceptance' });
  assert.equal(seen.length, 60);
  assert.ok(seen.every((entry) => entry.strategy === 'agent'));
  assert.equal(seen.filter((entry) => entry.cookie === 'rag_session=member').length, 10);
  assert.equal(report.enhancement.rewriteOnly.overall.retryEvidenceTotal, 20);
  assert.equal(report.enhancement.enhanced.byRetrieval.hybrid.successful, 30);
  assert.equal(report.cases[0].enhancement.enhanced.response.agent.intent, 'balanced');
  assert.deepEqual(report.cases[0].enhancement.enhanced.response.agent.firstSearch, { sources: [] });
});

test('search metadata and restricted sources are assessed independently', () => {
  const item = acceptance.find((entry) => entry.kind === 'permission');
  const source = { title: item.forbiddenTitle, section: 'E102 故障恢复', library: 'general' };
  assert.equal(assessSearch(item, 'vector', { sources: [source] }).availability, 'unknown');
  assert.equal(assessSearch(item, 'vector', { sources: [source] }).forbidden, 1);
  assert.equal(assessSearch(item, 'vector', { sources: [], retrieval: { mode: 'keyword', degraded: true } }).availability, 'degraded');
  assert.equal(assessSearch(item, 'vector', { sources: [], retrieval: { mode: 'vector', degraded: false } }).availability, 'available');
  assert.throws(() => assessSearch(item, 'vector', { sources: [{}] }), /Malformed source/);
});

test('runner sends modes, sessions, library filters and optional answer requests', async (t) => {
  const seen = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ path: url.pathname, params: url.searchParams, cookie: req.headers.cookie, body });
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/session') {
      const { username } = JSON.parse(body);
      res.setHeader('set-cookie', `rag_session=${username}; Path=/; HttpOnly`);
      res.end('{}');
    } else if (url.pathname === '/api/search') {
      const item = acceptance.find((entry) => entry.question === url.searchParams.get('q'));
      const sources = item.kind === 'answerable' ? [{ library: item.library, title: item.title, section: item.section }] : [];
      res.end(JSON.stringify({ sources, retrieval: { mode: url.searchParams.get('mode'), degraded: false } }));
    } else res.end(JSON.stringify({ status: 'insufficient', answer: '现有资料缺少依据，无法确认。', citations: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const report = await run({ base: `http://127.0.0.1:${server.address().port}`, suite: 'acceptance', answers: true });
  assert.equal(report.cases.length, 30);
  for (const mode of ['keyword', 'vector', 'hybrid']) {
    assert.equal(report.retrieval[mode].available, 30);
    assert.equal(report.retrieval[mode].evidenceMatches, 20);
    assert.equal(report.retrieval[mode].permissionLeaks, 0);
  }
  assert.equal(seen.filter((entry) => entry.path === '/api/answers').length, 30);
  const restricted = seen.filter((entry) => entry.path === '/api/search' && entry.cookie === 'rag_session=member');
  assert.equal(restricted.length, 30);
  assert.equal(restricted.filter((entry) => entry.params.get('library') === 'engineering').length, 15);
  assert.equal(restricted.filter((entry) => !entry.params.has('library')).length, 15);
  assert.equal(report.cases.find((item) => item.id === 'acc-21').answer.required[0].present, true);
});
