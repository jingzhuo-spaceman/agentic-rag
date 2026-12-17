import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { samples } from '../backend/fixtures/demo-documents.ts';
import { dev, acceptance } from './cases.mjs';
import { assessSearch, run } from './run.mjs';

test('case inventory and expected evidence agree with latest fixtures', () => {
  assert.equal(dev.length, 10);
  assert.deepEqual(Object.fromEntries(['answerable', 'no-answer', 'permission'].map((kind) =>
    [kind, acceptance.filter((item) => item.kind === kind).length])), { answerable: 20, 'no-answer': 5, permission: 5 });
  assert.equal(new Set([...dev, ...acceptance].map((item) => item.id)).size, 40);
  for (const item of [...dev, ...acceptance].filter((entry) => entry.kind === 'answerable')) {
    const sample = samples.find((entry) => entry.title === item.title && entry.library === item.library);
    assert.ok(sample, item.id);
    const latest = sample.versions.at(-1);
    assert.ok(latest.includes(item.section), item.id);
    for (const text of item.required) assert.ok(latest.includes(text), `${item.id}: ${text}`);
  }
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
