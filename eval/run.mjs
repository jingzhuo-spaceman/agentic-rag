import { dev, acceptance, routingDev, routingAcceptance } from './cases.mjs';
import { summarizeRouting } from './routing.mjs';

const modes = ['keyword', 'vector', 'hybrid'];

function options(args) {
  const result = { base: 'http://127.0.0.1:8788', suite: 'all', answers: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--answers') result.answers = true;
    else if (arg === '--ab') result.ab = true;
    else if (arg === '--help') result.help = true;
    else if (arg === '--base' || arg === '--compare-base' || arg === '--routing-base' || arg === '--suite') {
      if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      result[arg === '--compare-base' ? 'compareBase' : arg === '--routing-base' ? 'routingBase' : arg.slice(2)] = args[++index];
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (!['all', 'dev', 'acceptance'].includes(result.suite)) throw new Error('Suite must be all, dev, or acceptance');
  for (const key of ['base', 'compareBase', 'routingBase']) {
    if (!result[key]) continue;
    const base = new URL(result[key]);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
      throw new Error('Base must be an HTTP(S) origin without credentials, path, query, or fragment');
    }
    result[key] = base.origin;
  }
  if (result.routingBase === result.base) throw new Error('Routing comparison needs two differently configured origins');
  if (result.compareBase === result.base) throw new Error('Expansion comparison needs two differently configured origins');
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

export function assessAnswer(item, body) {
  if (!body || !Array.isArray(body.sources) || (body.citations != null && !Array.isArray(body.citations))) throw new Error('Missing answer sources or malformed citations array');
  const citations = body.citations ?? [];
  if (body.sources.some((source) => !source || typeof source.title !== 'string' || typeof source.section !== 'string' ||
      typeof source.library !== 'string' || typeof source.url !== 'string') ||
      citations.some((citation) => !citation || typeof citation.url !== 'string')) throw new Error('Malformed answer sources or citations');
  const sources = body.sources;
  const cited = new Set(citations.map(({ url }) => url));
  const target = (source) => source.title === item.title && source.library === item.library && source.section.includes(item.section);
  const evidenceHit5 = item.kind === 'answerable' ? sources.slice(0, 5).some(target) : null;
  const evidenceCited = item.kind === 'answerable' ? sources.some((source) => target(source) && cited.has(source.url)) : null;
  const citationsValid = (body.status !== 'answered' || citations.length > 0) && citations.every(({ url }) => sources.some((source) => source.url === url));
  const permissionLeak = item.kind === 'permission' && sources.some((source) =>
    source.library === 'engineering' || source.title === item.forbiddenTitle);
  const metadata = body.retrieval;
  const retrieval = !metadata || typeof metadata.mode !== 'string' || typeof metadata.degraded !== 'boolean' ? 'unknown'
    : metadata.degraded ? 'degraded' : metadata.mode === 'hybrid' ? 'hybrid' : metadata.mode === 'keyword' ? 'keyword' : 'other';
  return { retrieval, searches: Number.isInteger(body.agent?.searches) ? body.agent.searches : null,
    evidenceHit5, evidenceCited, citationsValid, permissionLeak,
    unsupportedAnswer: item.kind !== 'answerable' ? body.status === 'answered' : null,
    expectedTermsAndCitation: item.kind === 'answerable' ? body.status === 'answered' && evidenceCited && citationsValid &&
      item.required.every((text) => body.answer?.includes(text)) : null };
}

const intents = ['exact', 'comparison', 'semantic', 'balanced'];

export function assessRouting(item, body, treatment, filtered) {
  const answer = assessAnswer(item, body);
  const agent = body.agent;
  const intent = treatment && intents.includes(agent?.intent) ? agent.intent : null;
  const intentValid = treatment ? intent !== null : agent?.intent === undefined;
  let firstSearch = null;
  let firstState = 'missingMetadata';
  if (agent && typeof agent === 'object' && !Array.isArray(agent)) {
    if (agent.firstSearch === undefined && agent.searches === 0) firstState = 'noFirstSearch';
    else if (agent.firstSearch !== undefined) {
      try {
        firstSearch = assessSearch(item, 'hybrid', agent.firstSearch);
        if (modes.includes(firstSearch.reportedMode) && typeof firstSearch.degraded === 'boolean') {
          firstState = firstSearch.degraded ? 'degraded' : firstSearch.reportedMode === 'hybrid' ? 'available' : 'nonHybrid';
        }
      } catch { firstState = 'missingMetadata'; }
    }
  }
  const index = item.kind === 'answerable' && firstSearch ? firstSearch.sources.slice(0, 5).findIndex((source) =>
    source.library === item.library && source.title === item.title && source.section.includes(item.section)) : -1;
  return { ...answer, status: body.status ?? null, intent, intentValid, firstState, firstSearch,
    rank: index < 0 ? null : index + 1,
    noScopeCandidate: item.kind === 'permission' && filtered && firstState === 'noFirstSearch',
    firstLeak: item.kind === 'permission' ? Boolean(firstSearch?.forbidden) : null,
    noAnswer: item.kind === 'no-answer' ? body.status === 'insufficient' : null };
}

async function compareAnswer(base, cookie, item, strategy) {
  const start = performance.now();
  try {
    const { body } = await request(`${base}/api/answers`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ question: item.question, library: item.library, strategy }),
    }, 55_000);
    return { response: body, elapsedMs: Math.round(performance.now() - start), costUsd: null, ...assessAnswer(item, body) };
  } catch (error) {
    return { error: error.message, elapsedMs: Math.round(performance.now() - start), costUsd: null };
  }
}

async function routingAnswer(base, cookie, item, treatment, filtered) {
  const start = performance.now();
  try {
    const payload = { question: item.question, strategy: 'agent' };
    if (filtered && item.library) payload.library = item.library;
    const { body } = await request(`${base}/api/answers`, { method: 'POST',
      headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(payload) }, 55_000);
    return { ...assessRouting(item, body, treatment, filtered), response: body, elapsedMs: Math.round(performance.now() - start) };
  } catch (error) { return { error: error.message, elapsedMs: Math.round(performance.now() - start) }; }
}

export function summarizeAnswers(rows) {
  const summarize = (entries) => {
    const successful = entries.filter((row) => !row.error);
    const answerable = successful.filter((row) => row.evidenceHit5 !== null);
    const retry = answerable.filter((row) => row.searches === 2);
    const elapsed = successful.map((row) => row.elapsedMs).sort((a, b) => a - b);
    const percentile = (fraction) => elapsed.length ? elapsed[Math.ceil(elapsed.length * fraction) - 1] : null;
    return { total: entries.length, successful: successful.length, errors: entries.length - successful.length,
      evidenceHit5: answerable.filter((row) => row.evidenceHit5).length, evidenceTotal: answerable.length,
      retryEvidenceHit5: retry.filter((row) => row.evidenceHit5).length, retryEvidenceTotal: retry.length,
      correctCitedAnswers: answerable.filter((row) => row.expectedTermsAndCitation).length,
      invalidCitations: successful.filter((row) => !row.citationsValid).length,
      unsupportedAnswers: successful.filter((row) => row.unsupportedAnswer).length,
      refusalTotal: successful.filter((row) => row.unsupportedAnswer !== null).length,
      permissionLeaks: successful.filter((row) => row.permissionLeak).length,
      p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
  };
  return { overall: summarize(rows), byRetrieval: Object.fromEntries(['hybrid', 'keyword', 'degraded', 'other', 'unknown']
    .map((bucket) => [bucket, summarize(rows.filter((row) => !row.error && row.retrieval === bucket))])) };
}

export async function run(config) {
  const cases = [
    ...(config.suite === 'acceptance' ? [] : dev), ...(config.suite === 'dev' ? [] : acceptance),
    ...(config.routingBase && config.suite !== 'acceptance' ? routingDev : []),
    ...(config.routingBase && config.suite !== 'dev' ? routingAcceptance : []),
  ];
  const accounts = new Set(cases.map((item) => item.kind === 'permission' ? 'member' : 'engineer'));
  const cookies = {};
  for (const account of accounts) {
    const password = process.env[`${account.toUpperCase()}_PASSWORD`] ?? `local-${account}-p1`;
    cookies[account] = await login(config.base, account, password);
  }
  const compareCookies = {};
  if (config.compareBase) for (const account of accounts) {
    const password = process.env[`${account.toUpperCase()}_PASSWORD`] ?? `local-${account}-p1`;
    compareCookies[account] = await login(config.compareBase, account, password);
  }
  const routingCookies = {};
  if (config.routingBase) for (const account of accounts) {
    const password = process.env[`${account.toUpperCase()}_PASSWORD`] ?? `local-${account}-p1`;
    routingCookies[account] = await login(config.routingBase, account, password);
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
    if (config.compareBase) {
      const account = item.kind === 'permission' ? 'member' : 'engineer';
      row.enhancement = {
        rewriteOnly: await compareAnswer(config.base, cookie, item, 'agent'),
        enhanced: await compareAnswer(config.compareBase, compareCookies[account], item, 'agent'),
      };
    }
    if (config.routingBase) {
      const account = item.kind === 'permission' ? 'member' : 'engineer';
      row.routing = { control: await routingAnswer(config.base, cookies[account], item, false, true),
        treatment: await routingAnswer(config.routingBase, routingCookies[account], item, true, true) };
      if (item.kind === 'permission') row.routing.unfiltered = {
        control: await routingAnswer(config.base, cookies[account], item, false, false),
        treatment: await routingAnswer(config.routingBase, routingCookies[account], item, true, false),
      };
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
  if (config.compareBase) report.enhancement = { rewriteOnlyBase: config.base, enhancedBase: config.compareBase,
    ...Object.fromEntries(['rewriteOnly', 'enhanced'].map((variant) =>
      [variant, summarizeAnswers(report.cases.map((row) => row.enhancement[variant]))])) };
  if (config.routingBase) {
    const pairs = report.cases.flatMap((row) => [{ kind: row.kind, ...row.routing },
      ...(row.routing.unfiltered ? [{ kind: row.kind, ...row.routing.unfiltered }] : [])]);
    report.routing = { controlBase: config.base, treatmentBase: config.routingBase, ...summarizeRouting(pairs) };
  }
  return report;
}

if (import.meta.main) {
  try {
    const config = options(process.argv.slice(2));
    if (config.help) console.log('Usage: node eval/run.mjs [--base http://127.0.0.1:8788] [--compare-base http://127.0.0.1:8789] [--routing-base http://127.0.0.1:8790] [--suite all|dev|acceptance] [--answers] [--ab]');
    else {
      const report = await run(config);
      console.log(JSON.stringify(report, null, 2));
      if ([...Object.values(report.retrieval), ...Object.values(report.comparison ?? {})]
        .some((result) => result.errors || result.permissionLeaks) ||
        ['rewriteOnly', 'enhanced'].some((variant) => report.enhancement?.[variant].overall.errors || report.enhancement?.[variant].overall.permissionLeaks) ||
        report.routing?.errors || report.routing?.firstLeaks || report.routing?.finalLeaks) process.exitCode = 1;
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
