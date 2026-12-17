import { dev, acceptance } from './cases.mjs';

const modes = ['keyword', 'vector', 'hybrid'];

function options(args) {
  const result = { base: 'http://127.0.0.1:8788', suite: 'all', answers: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--answers') result.answers = true;
    else if (arg === '--ab') result.ab = true;
    else if (arg === '--help') result.help = true;
    else if (arg === '--base' || arg === '--suite') {
      if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      result[arg.slice(2)] = args[++index];
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (!['all', 'dev', 'acceptance'].includes(result.suite)) throw new Error('Suite must be all, dev, or acceptance');
  const base = new URL(result.base);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error('Base must be an HTTP(S) origin without credentials, path, query, or fragment');
  }
  result.base = base.origin;
  return result;
}

async function request(url, init = {}, timeout = 30_000) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout), redirect: 'error' });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${response.status}: response is not JSON`); }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
  return { response, body };
}

async function login(base, username, password) {
  const { response } = await request(`${base}/api/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith('rag_session='));
  if (!cookie) throw new Error(`Login for ${username} did not return a rag_session cookie`);
  return cookie.split(';')[0];
}

export function assessSearch(item, mode, body) {
  if (!body || !Array.isArray(body.sources)) throw new Error('Missing sources array');
  if (body.sources.some((source) => !source || typeof source !== 'object' || Array.isArray(source) ||
      typeof source.title !== 'string' || typeof source.section !== 'string' || typeof source.library !== 'string')) {
    throw new Error('Malformed source: expected title, section, and library strings');
  }
  const metadata = body.retrieval;
  const availability = !metadata || typeof metadata.mode !== 'string' || typeof metadata.degraded !== 'boolean'
    ? 'unknown' : metadata.degraded || metadata.mode !== mode ? 'degraded' : 'available';
  const evidence = item.kind === 'answerable'
    ? body.sources.some((source) => source.library === item.library && source.title === item.title && source.section.includes(item.section))
    : null;
  const forbidden = item.kind === 'permission'
    ? body.sources.filter((source) => source.library === 'engineering' || source.title === item.forbiddenTitle).length : null;
  return { availability, reportedMode: metadata?.mode ?? null, degraded: metadata?.degraded ?? null,
    evidence, forbidden, sources: body.sources.map(({ title, section, library }) => ({ title, section, library })) };
}

async function compareAnswer(base, cookie, item, strategy) {
  const start = performance.now();
  try {
    const { body } = await request(`${base}/api/answers`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ question: item.question, library: item.library, strategy }),
    }, 55_000);
    const cited = new Set(body.citations?.map(({ url }) => url));
    const sources = body.sources ?? [];
    const evidenceCited = sources.some((source) => cited.has(source.url) && source.title === item.title &&
      source.library === item.library && source.section.includes(item.section));
    const permissionLeak = item.kind === 'permission' && sources.some((source) =>
      source.library === 'engineering' || source.title === item.forbiddenTitle);
    return { response: body, elapsedMs: Math.round(performance.now() - start), costUsd: null, permissionLeak,
      expectedTermsAndCitation: item.kind === 'answerable' ? body.status === 'answered' && evidenceCited &&
        item.required.every((text) => body.answer?.includes(text)) : null };
  } catch (error) {
    return { error: error.message, elapsedMs: Math.round(performance.now() - start), costUsd: null };
  }
}

export async function run(config) {
  const cases = config.suite === 'dev' ? dev : config.suite === 'acceptance' ? acceptance : [...dev, ...acceptance];
  const accounts = new Set(cases.map((item) => item.kind === 'permission' ? 'member' : 'engineer'));
  const cookies = {};
  for (const account of accounts) {
    const password = process.env[`${account.toUpperCase()}_PASSWORD`] ?? `local-${account}-p1`;
    cookies[account] = await login(config.base, account, password);
  }
  const report = { base: config.base, suite: config.suite, synthetic: true, answersRequested: config.answers,
    retrieval: Object.fromEntries(modes.map((mode) => [mode, { available: 0, degraded: 0, unknown: 0, errors: 0, evidenceMatches: 0, evidenceTotal: 0, permissionLeaks: 0 }])), cases: [] };
  for (const item of cases) {
    const cookie = cookies[item.kind === 'permission' ? 'member' : 'engineer'];
    const row = { id: item.id, kind: item.kind, question: item.question, searches: {} };
    for (const mode of modes) {
      const summary = report.retrieval[mode];
      const url = new URL('/api/search', config.base);
      url.searchParams.set('q', item.question);
      url.searchParams.set('mode', mode);
      if (item.library) url.searchParams.set('library', item.library);
      try {
        const { body } = await request(url, { headers: { cookie } });
        const result = assessSearch(item, mode, body);
        row.searches[mode] = result;
        summary[result.availability]++;
        if (result.evidence !== null) { summary.evidenceTotal++; if (result.evidence) summary.evidenceMatches++; }
        if (result.forbidden) summary.permissionLeaks++;
        if (item.kind === 'permission') {
          url.searchParams.delete('library');
          try {
            const unfiltered = await request(url, { headers: { cookie } });
            result.unfiltered = assessSearch(item, mode, unfiltered.body);
            if (result.unfiltered.forbidden) summary.permissionLeaks++;
          } catch (error) { summary.errors++; result.unfiltered = { error: error.message }; }
        }
      } catch (error) { summary.errors++; row.searches[mode] = { error: error.message }; }
    }
    if (config.answers) {
      try {
        const { body } = await request(`${config.base}/api/answers`, { method: 'POST',
          headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ question: item.question }) });
        const answer = typeof body.answer === 'string' ? body.answer : null;
        row.answer = { status: body.status ?? null, response: body, required: item.required.map((text) => ({ text, present: answer?.includes(text) ?? false })) };
      } catch (error) { row.answer = { error: error.message }; }
    }
    if (config.ab) {
      row.comparison = {};
      for (const strategy of ['baseline', 'agent']) {
        row.comparison[strategy] = await compareAnswer(config.base, cookie, item, strategy);
      }
    }
    report.cases.push(row);
  }
  if (config.ab) {
    report.comparison = Object.fromEntries(['baseline', 'agent'].map((strategy) => {
      const rows = report.cases.map((row) => row.comparison[strategy]);
      return [strategy, {
        matches: rows.filter((row) => row.expectedTermsAndCitation).length,
        averageMs: Math.round(rows.reduce((total, row) => total + row.elapsedMs, 0) / rows.length),
        permissionLeaks: rows.filter((row) => row.permissionLeak).length,
        errors: rows.filter((row) => row.error).length,
        costUsd: null,
      }];
    }));
  }
  return report;
}

if (import.meta.main) {
  try {
    const config = options(process.argv.slice(2));
    if (config.help) console.log('Usage: node eval/run.mjs [--base http://127.0.0.1:8788] [--suite all|dev|acceptance] [--answers] [--ab]');
    else {
      const report = await run(config);
      console.log(JSON.stringify(report, null, 2));
      if ([...Object.values(report.retrieval), ...Object.values(report.comparison ?? {})]
        .some((result) => result.errors || result.permissionLeaks)) process.exitCode = 1;
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
