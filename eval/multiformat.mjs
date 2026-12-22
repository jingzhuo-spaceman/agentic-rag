import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createApplication } from '../backend/dist/src/application.js';
import { KnowledgeStore } from '../backend/dist/src/database/knowledge-store.js';
import { createPool } from '../backend/dist/src/database/postgres.js';
import { Observability } from '../backend/dist/src/runtime/observability.js';
import { Runtime } from '../backend/dist/src/runtime/runtime.module.js';
import { hasAnchors, scoreSearch, summarizeSearch } from './multiformat-metrics.mjs';
import { evaluateRerank, rerankExtraCases, rerankFixture, summarizeRerank } from './rerank-ab.mjs';

const library = 'general';
const username = 'eval-admin';
const formats = ['docx', 'xlsx', 'png', 'md'];
const groups = ['docx', 'xlsx', 'png', 'cross', 'negative'];
const modes = ['keyword', 'vector', 'hybrid'];
const log = (message) => console.error(`[multiformat] ${message}`);

function readManifest({ documents, cases, rerankAB = false }) {
  const titles = new Set();
  const manifest = Object.create(null);
  const validateAnchors = (anchors) => Array.isArray(anchors) && anchors.length > 0 &&
    anchors.every((anchor) => typeof anchor === 'string' && /[\p{L}\p{N}]/u.test(anchor));
  for (const document of documents) {
    const { key, filename, title, format, checks } = document;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key) || manifest[key] || !formats.includes(format) ||
        filename !== basename(filename) || !filename.endsWith(`.${format}`) || !title || titles.has(title) ||
        !Array.isArray(checks) || !checks.length || !checks.every(validateAnchors)) {
      throw new Error(`Invalid fixture: ${key}`);
    }
    manifest[key] = document;
    titles.add(title);
  }
  const ids = new Set();
  for (const { id, group, kind, question, expected } of cases) {
    if (ids.has(id) || !id || !(groups.includes(group) || (rerankAB && group === 'md')) || !['exact', 'paraphrase', 'cross', 'negative'].includes(kind) ||
        typeof question !== 'string' || !question.trim() || question.length > 500 || !Array.isArray(expected) ||
        (expected.length === 0) !== (group === 'negative') || expected.some(({ document, anchors }) =>
          !manifest[document] || (group !== 'cross' && group !== manifest[document].format) || !validateAnchors(anchors)) ||
        (group === 'cross' && new Set(expected.map(({ document }) => manifest[document].format)).size < 2)) {
      throw new Error(`Invalid case: ${id}`);
    }
    ids.add(id);
  }
  if (!documents.length || !cases.length) throw new Error('The evaluation manifest must not be empty');
  return manifest;
}

function apiClient(base) {
  let cookie;
  return async (path, options = {}) => {
    const { timeoutMs = 40_000, onResponse, ...request } = options;
    const response = await fetch(`${base}${path}`, {
      ...request, headers: { ...request.headers, ...(cookie ? { Cookie: cookie } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    onResponse?.(response);
    if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path.split('?')[0]}: HTTP ${response.status}`);
    if (path === '/api/session') {
      cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
      if (!cookie?.startsWith('rag_session=')) throw new Error('Missing login cookie');
    }
    return response.status === 204 ? undefined : response.json();
  };
}

async function ingest(api, fixtures, documents, overrides = {}) {
  const uploads = [];
  for (const { key, filename, title, format, checks } of documents) {
    const result = { key, filename, title, format, checks: checks.map((anchors) => ({ anchors, present: false })) };
    uploads.push(result);
    try {
      const bytes = await readFile(overrides[key] ?? join(fixtures, filename));
      result.bytes = bytes.length;
      result.sha256 = createHash('sha256').update(bytes).digest('hex');
      const body = new FormData();
      for (const [name, value] of Object.entries({ library, key, title })) body.append(name, value);
      body.append('file', new Blob([bytes]), filename);
      const { id, state, duplicate } = await api('/api/manage/documents', { method: 'POST', body });
      if (!id || state !== 'queued' || duplicate) throw new Error('Expected a fresh upload in the isolated schema');
      result.version = id;
      result.state = state;
    } catch (error) {
      result.state = 'upload_failed';
      result.error = error.message;
      log(`${filename}: ${result.error}`);
    }
  }
  const waiting = new Map(uploads.filter(({ version }) => version).map((item) => [item.version, item]));
  const deadline = Date.now() + 16 * 60_000;
  while (waiting.size > 0 && Date.now() < deadline) {
    const listing = await api('/api/manage/documents');
    for (const document of listing.documents) {
      for (const { id, state, error } of document.versions) {
        const upload = waiting.get(id);
        if (!upload) continue;
        upload.state = state;
        if (state !== 'ready' && state !== 'failed') continue;
        waiting.delete(id);
        if (state === 'failed') upload.error = error;
        else {
          try {
            const { sources } = await api(`/api/manage/versions/${id}/preview`);
            if (!Array.isArray(sources) || !sources.length) throw new Error('Parsed preview has no chunks');
            upload.preview = sources.map(({ id, section, text }) => ({ id, section, text }));
            for (const check of upload.checks) check.present = sources.some(({ text }) => hasAnchors(text, check.anchors));
            await api(`/api/manage/versions/${id}/publish`, { method: 'POST' });
            upload.state = 'published';
          } catch (error) {
            upload.state = 'publish_failed';
            upload.error = error.message;
          }
        }
        log(`${upload.filename}: ${upload.state} (${upload.preview?.length ?? 0} chunks, ${upload.checks.filter(({ present }) => present).length}/${upload.checks.length} content checks)`);
      }
    }
    if (waiting.size) await sleep(700);
  }
  for (const upload of waiting.values()) upload.error = 'Ingestion deadline exceeded';
  return uploads;
}

async function evaluate(api, cases, documents, requestedModes, vectorIntervalMs) {
  const rows = [];
  let nextVectorRequest = 0;
  for (const [index, item] of cases.entries()) {
    for (let offset = 0; offset < requestedModes.length; offset++) {
      const mode = requestedModes[(index + offset) % requestedModes.length];
      const row = { id: item.id, group: item.group, kind: item.kind, requestedMode: mode };
      rows.push(row);
      const params = new URLSearchParams({ q: item.question, library, mode });
      if (mode !== 'keyword' && vectorIntervalMs) {
        const delay = nextVectorRequest - performance.now();
        if (delay > 0) await sleep(Math.ceil(delay));
        nextVectorRequest = performance.now() + vectorIntervalMs;
      }
      const started = performance.now();
      try {
        const { sources, retrieval } = await api(`/api/search?${params}`);
        row.elapsedMs = performance.now() - started;
        if (!Array.isArray(sources) || sources.length > 5 || new Set(sources.map(({ id }) => id)).size !== sources.length ||
            sources.some((source) => ['id', 'title', 'section', 'text'].some((key) => typeof source[key] !== 'string') ||
              source.library !== library)) throw new Error('Invalid or out-of-scope retrieval sources');
        row.retrieval = retrieval;
        row.health = !modes.includes(retrieval?.mode) || typeof retrieval?.degraded !== 'boolean' ? 'unknown'
          : retrieval.mode !== mode || retrieval.degraded ? 'degraded' : 'available';
        row.sources = sources.map(({ id, title, section }) => ({ id, title, section }));
        if (item.expected.length) row.score = scoreSearch(sources, item.expected, documents);
      } catch (error) {
        row.elapsedMs = performance.now() - started;
        row.health = 'error';
        row.error = error.message;
      }
    }
    if ((index + 1) % 5 === 0 || index + 1 === cases.length) log(`Scored ${index + 1}/${cases.length} queries`);
  }
  return rows;
}

async function evaluateAnswers(api, cases, strategy, jobs, traces) {
  const answers = [];
  let next = 0;
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (next < cases.length) {
      const index = next++;
      const { id, group, kind, question } = cases[index];
      const row = { id, group, kind };
      answers[index] = row;
      const started = performance.now();
      try {
        row.response = await api('/api/answers', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question, library, strategy }), timeoutMs: 135_000,
          onResponse: (response) => { row.requestId = response.headers.get('x-request-id'); },
        });
        if (!row.response?.status || !Array.isArray(row.response.sources)) throw new Error('Invalid answer response');
      } catch (error) {
        row.error = error.message;
      } finally {
        row.elapsedMs = performance.now() - started;
        row.trace = traces.get(row.requestId) ?? [];
      }
      log(`${strategy} ${id}: ${row.error ?? row.response.status}`);
    }
  }));
  return answers;
}

function summarizeMode(rows, mode) {
  const matching = rows.filter(({ requestedMode }) => requestedMode === mode);
  const available = matching.filter(({ health }) => health === 'available');
  const summarize = (items) => {
    const positives = items.filter(({ score }) => score);
    const negatives = items.filter(({ group }) => group === 'negative');
    return {
      positive: summarizeSearch(positives),
      fullyRecalledAt5: positives.filter(({ score }) => score.recallAt5 === 1).length,
      negatives: { total: negatives.length, nonempty: negatives.filter(({ sources }) => sources.length > 0).length },
    };
  };
  return {
    availability: Object.fromEntries(['available', 'degraded', 'unknown', 'error'].map((status) =>
      [status, matching.filter(({ health }) => health === status).length])),
    ...summarize(available),
    byGroup: Object.fromEntries(groups.filter((group) => group !== 'negative').map((group) =>
      [group, summarizeSearch(available.filter((row) => row.group === group))])),
    byKind: Object.fromEntries(['exact', 'paraphrase', 'cross'].map((kind) =>
      [kind, summarizeSearch(available.filter((row) => row.kind === kind))])),
    allResponses: summarize(matching.filter(({ health }) => health === 'available' || health === 'degraded' || health === 'unknown')),
    degraded: summarize(matching.filter(({ health }) => health === 'degraded')),
  };
}

async function run() {
  const { values } = parseArgs({ options: {
    fixtures: { type: 'string', default: 'output/multiformat/fixtures' },
    report: { type: 'string', default: 'output/multiformat/report.json' },
    'vector-interval-ms': { type: 'string', default: '0' },
    'keyword-only': { type: 'boolean' },
    'rerank-ab': { type: 'boolean' },
    'answer-strategy': { type: 'string' },
    'answer-jobs': { type: 'string', default: '1' },
  } });
  const answerStrategy = values['answer-strategy'];
  const rerankAB = values['rerank-ab'];
  if (rerankAB && (values['keyword-only'] || answerStrategy)) {
    throw new Error('--rerank-ab cannot be combined with --keyword-only or --answer-strategy');
  }
  if (rerankAB && !process.env.RERANK_MODEL?.trim()) throw new Error('--rerank-ab requires RERANK_MODEL');
  const answerJobs = Number(values['answer-jobs']);
  if (answerStrategy && (!['agent', 'baseline'].includes(answerStrategy) || process.env.LLM_PROVIDER !== 'codex' ||
      (answerStrategy === 'agent' && process.env.AGENT_ENABLED !== '1'))) {
    throw new Error('Use --answer-strategy baseline or agent with LLM_PROVIDER=codex (and AGENT_ENABLED=1 for Agent)');
  }
  if (!Number.isInteger(answerJobs) || answerJobs < 1 || answerJobs > 4) throw new Error('--answer-jobs must be between 1 and 4');
  const vectorIntervalMs = Number(values['vector-interval-ms']);
  if (!Number.isInteger(vectorIntervalMs) || vectorIntervalMs < 0 || vectorIntervalMs > 60_000) {
    throw new Error('--vector-interval-ms must be an integer from 0 to 60000');
  }
  const input = JSON.parse(await readFile(new URL('./multiformat-cases.json', import.meta.url), 'utf8'));
  const documents = rerankAB ? [...input.documents, rerankFixture.document] : input.documents;
  const cases = rerankAB ? [...input.cases, ...rerankExtraCases] : input.cases;
  const manifest = readManifest({ documents, cases, rerankAB });
  const connectionString = process.env.TEST_POSTGRES_URL;
  if (!connectionString) throw new Error('Set TEST_POSTGRES_URL to a separate local evaluation database');
  const database = new URL(connectionString);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) ||
      (process.env.DATABASE_URL && database.pathname === new URL(process.env.DATABASE_URL).pathname)) {
    throw new Error('TEST_POSTGRES_URL must use a loopback host and a different database name than DATABASE_URL');
  }
  const requestedModes = values['keyword-only'] ? ['keyword'] : modes;
  const embeddingModel = values['keyword-only'] ? null : process.env.EMBEDDING_MODEL;
  if (!values['keyword-only'] && (!process.env.OPENROUTER_API_KEY || !embeddingModel)) {
    throw new Error('Configure OPENROUTER_API_KEY and EMBEDDING_MODEL for vector/hybrid, or use --keyword-only');
  }
  delete process.env.DATABASE_URL;
  delete process.env.AGENT_CHECKPOINT_DATABASE_URL;
  if (values['keyword-only']) delete process.env.OPENROUTER_API_KEY;
  if (!answerStrategy) process.env.LLM_PROVIDER = 'off';
  process.env.MINERU_PROVIDER = 'local';

  const schema = `eval_multiformat_${randomUUID().replaceAll('-', '')}`;
  const admin = createPool(connectionString);
  const dataDir = await mkdtemp(join(tmpdir(), 'rag-multiformat-'));
  const startedAt = new Date().toISOString();
  let created = false;
  let store;
  let app;
  let indexedChunks = 0;
  const indexFailures = {};
  const embeddingTransport = {};
  const answerTraces = new Map();
  const originalFetch = globalThis.fetch;
  const observability = new Observability((entry) => {
    if (entry.requestId && answerStrategy) {
      const trace = answerTraces.get(entry.requestId) ?? [];
      trace.push(entry);
      answerTraces.set(entry.requestId, trace);
    }
    if (entry.event !== 'index.batch' || entry.worker !== 'vector') return;
    if (entry.outcome === 'succeeded') indexedChunks += entry.items;
    else if (entry.outcome === 'failed') indexFailures[entry.reason] = (indexFailures[entry.reason] ?? 0) + 1;
  });
  try {
    // Count provider status without logging credentials, prompts, or response bodies.
    if (embeddingModel) globalThis.fetch = async (input, init) => {
      if (input !== 'https://openrouter.ai/api/v1/embeddings') return originalFetch(input, init);
      let status = 'network_error';
      try {
        const response = await originalFetch(input, init);
        status = String(response.status);
        return response;
      } finally {
        embeddingTransport[status] = (embeddingTransport[status] ?? 0) + 1;
      }
    };
    await admin.query(`CREATE SCHEMA ${schema}`);
    created = true;
    store = await KnowledgeStore.open(dataDir, { connectionString, schema });
    const password = randomBytes(24).toString('base64url');
    await store.createUser(username, password, { [library]: 'admin' });
    app = await createApplication({ store, dataDir, externalServices: true, observability,
      ...(rerankAB ? { agentIntentRouting: true } : {}) });
    if (rerankAB && typeof app.get(Runtime).compareReranking !== 'function') {
      throw new Error('Runtime.compareReranking is unavailable; build the backend with rerank comparison support');
    }
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    const api = apiClient(await app.getUrl());
    await api('/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
    });
    const overrides = {};
    if (rerankAB) {
      overrides[rerankFixture.document.key] = join(dataDir, rerankFixture.document.filename);
      await writeFile(overrides[rerankFixture.document.key], rerankFixture.text);
    }
    const uploads = await ingest(api, resolve(values.fixtures), documents, overrides);
    const published = uploads.filter(({ state }) => state === 'published');
    const parsedChunks = published.reduce((total, item) => total + item.preview.length, 0);
    if (embeddingModel && parsedChunks > 0) {
      const deadline = Date.now() + 90_000;
      while (indexedChunks < parsedChunks && Date.now() < deadline) await sleep(500);
      log(`Vector index ready for ${indexedChunks}/${parsedChunks} published chunks`);
    }
    const rows = answerStrategy || rerankAB ? [] : await evaluate(api, cases, manifest, requestedModes, vectorIntervalMs);
    const summary = Object.fromEntries((answerStrategy || rerankAB ? [] : requestedModes).map((mode) => [mode, summarizeMode(rows, mode)]));
    const answers = answerStrategy ? await evaluateAnswers(api, cases, answerStrategy, answerJobs, answerTraces) : undefined;
    const rerankRows = rerankAB ? await evaluateRerank(app.get(Runtime), cases, manifest, {
      username, library, vectorIntervalMs,
      onProgress: (done, total) => { if (done % 5 === 0 || done === total) log(`Compared ${done}/${total} queries`); },
    }) : undefined;
    const ingestion = Object.fromEntries(formats.map((format) => {
      const items = uploads.filter((item) => item.format === format);
      const checks = items.flatMap((item) => item.checks);
      return [format, { uploaded: items.filter(({ version }) => version).length, total: items.length,
        published: items.filter((item) => item.state === 'published').length,
        checksPresent: checks.filter(({ present }) => present).length, checks: checks.length }];
    }));
    const report = { startedAt, completedAt: new Date().toISOString(), embeddingModel, vectorIntervalMs,
      parsedChunks, indexedChunks, indexFailures, embeddingTransport, ingestion, summary, uploads, cases, rows,
      ...(rerankAB ? { rerankConfig: { model: process.env.RERANK_MODEL, agentIntentRouting: true },
        rerankSummary: summarizeRerank(rerankRows), rerankRows } : {}),
      ...(answerStrategy ? { answerConfig: { strategy: answerStrategy, jobs: answerJobs, provider: process.env.LLM_PROVIDER,
        dynamicTools: process.env.AGENT_DYNAMIC_TOOLS === '1', intentRouting: process.env.AGENT_INTENT_ROUTING === '1',
        queryEnhancement: process.env.AGENT_QUERY_ENHANCEMENT === '1', conversationPersistence: false }, answers } : {}) };
    await mkdir(dirname(resolve(values.report)), { recursive: true });
    await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`);
    log(`Report: ${resolve(values.report)}`);
    if (published.length !== uploads.length || (embeddingModel && indexedChunks !== parsedChunks) ||
        rows.some(({ health }) => health !== 'available') || rerankRows?.some((row) => row.error || !row.healthy || row.rerankStatus === 'fallback' ||
          (row.rerankStatus === 'skipped' && row.candidates.length >= 2)) || answers?.some(({ error, response }) =>
          error || response.status === 'generation_unavailable' || response.retrieval?.degraded)) process.exitCode = 1;
  } finally {
    try {
      await app?.close();
    } finally {
      globalThis.fetch = originalFetch;
      try {
        await store?.close();
        if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await admin.end();
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }
}

await run().catch((error) => {
  log(error.message);
  process.exitCode = 1;
});
