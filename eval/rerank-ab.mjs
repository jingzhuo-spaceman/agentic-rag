import { setTimeout as sleep } from 'node:timers/promises';
import { scoreSearch } from './multiformat-metrics.mjs';

const intents = ['exact', 'semantic', 'comparison', 'balanced'];
const statuses = ['applied', 'fallback', 'skipped'];

export const rerankFixture = {
  document: { key: 'md-rerank-code', filename: 'md-rerank-code.md', title: '海岚仓错误代码手册', format: 'md',
    checks: [['E101', '48箱'], ['E102', '2小时'], ['E103', '30分钟']] },
  text: `# 海岚仓错误代码手册

## E101 现行装箱标准
错误代码 E101：海岚仓冷链项目周转箱标准容量为48箱。

## E101 已废止装箱标准
错误代码 E101：上一版海岚仓冷链项目周转箱曾使用36箱，现已废止。

## E102 正式异常签收
错误代码 E102：真实冷链异常签收须在2小时内上报。

## E102 演练模拟签收
错误代码 E102：演练模拟签收可在4小时内登记，仅用于演练。

## E103 设备故障转交
错误代码 E103：扫描器故障须在30分钟内转交设备值班组。

## E103 培训排程
错误代码 E103：培训预留60分钟给班组讲解，不是故障转交时限。
`,
};

export const rerankExtraCases = [
  { id: 'md-rerank-error-code', group: 'md', kind: 'exact',
    question: '关于错误代码 E101，海岚仓冷链项目当前使用的周转箱标准容量是多少箱？',
    expected: [{ document: 'md-rerank-code', anchors: ['E101', '48箱'] }] },
  { id: 'md-rerank-error-report', group: 'md', kind: 'exact',
    question: '真实业务遇到 E102 的异常签收，多久之内要上报？',
    expected: [{ document: 'md-rerank-code', anchors: ['E102', '真实冷链异常签收', '2小时'] }] },
  { id: 'md-rerank-error-handoff', group: 'md', kind: 'exact',
    question: '现场扫描器出现 E103 后，要在多少分钟内交给哪个小组？',
    expected: [{ document: 'md-rerank-code', anchors: ['E103', '30分钟', '设备值班组'] }] },
  { id: 'docx-01-semantic', group: 'docx', kind: 'paraphrase',
    question: '如何理解海岚仓冷链项目的周转箱标准容量？',
    expected: [{ document: 'docx-01', anchors: ['海岚仓冷链项目', '48箱'] }] },
  { id: 'docx-03-semantic', group: 'docx', kind: 'paraphrase',
    question: '如何理解星港客服深夜接到求助后要多快第一次回复？',
    expected: [{ document: 'docx-03', anchors: ['星港客服夜班', '8分钟'] }] },
  { id: 'xlsx-02-semantic', group: 'xlsx', kind: 'paraphrase',
    question: '青禾门店四月因为货架没货而流失的销量是什么意思，涉及多少件？',
    expected: [{ document: 'xlsx-02', anchors: ['青禾门店四月销售', '16件'] }] },
  { id: 'cross-cold-chain-comparison', group: 'cross', kind: 'cross',
    question: '比较海岚仓四月冷链实际发出的箱数和五月计划发出的箱数。',
    expected: [{ document: 'xlsx-01', anchors: ['海岚仓四月冷链出货', '360箱'] },
      { document: 'png-01', anchors: ['海岚仓五月冷链调度', '400箱'] }] },
  { id: 'cross-support-comparison', group: 'cross', kind: 'cross',
    question: '比较星港客服四月实际解决的工单数和五月计划解决的工单数。',
    expected: [{ document: 'xlsx-03', anchors: ['星港客服四月工单', '420单'] },
      { document: 'png-03', anchors: ['星港客服五月工单目标', '450单'] }] },
];

function score(sources, expected, documents, cutoff) {
  if (!expected.length) return null;
  const { ranks } = scoreSearch(sources.slice(0, cutoff), expected, documents);
  const hits = ranks.filter((rank) => rank !== null);
  return { recall: hits.length / expected.length, mrr: hits.length ? 1 / Math.min(...hits) : 0 };
}

function validate(result, library) {
  if (!result || !intents.includes(result.intent) || !statuses.includes(result.rerankStatus) ||
      !['keyword', 'vector', 'hybrid'].includes(result.retrieval?.mode) ||
      typeof result.retrieval?.degraded !== 'boolean' ||
      ![result.baselineMs, result.treatmentMs].every((ms) => Number.isFinite(ms) && ms >= 0)) {
    throw new Error('Invalid rerank comparison metadata');
  }
  for (const name of ['candidates', 'baseline', 'treatment']) {
    const sources = result[name];
    if (!Array.isArray(sources) || new Set(sources.map((source) => source?.id)).size !== sources.length ||
        sources.some((source) => !source || ['id', 'title', 'section', 'text'].some((key) => typeof source[key] !== 'string') ||
          source.library !== library)) throw new Error(`Invalid or out-of-scope ${name} sources`);
  }
  const { candidates, baseline, treatment, rerankStatus } = result;
  const same = (left, right) => left.length === right.length && left.every((source, index) => source.id === right[index].id);
  const candidateIds = new Set(candidates.map(({ id }) => id));
  if (candidates.length > 20 || baseline.length > 5 || treatment.length > 5 ||
      !same(baseline, candidates.slice(0, 5)) || treatment.length !== baseline.length ||
      treatment.some(({ id }) => !candidateIds.has(id)) ||
      (rerankStatus !== 'applied' && !same(treatment, baseline)) ||
      (rerankStatus === 'applied' && (candidates.length < 2 || result.retrieval.mode !== 'hybrid' || result.retrieval.degraded))) {
    throw new Error('Invalid rerank comparison pairing or status');
  }
}

export async function evaluateRerank(runtime, cases, documents, { username, library, vectorIntervalMs = 0, onProgress = () => {} }) {
  if (typeof runtime.compareReranking !== 'function') throw new Error('Runtime.compareReranking is unavailable; build the backend with rerank comparison support');
  const rows = [];
  let nextVectorRequest = 0;
  for (const item of cases) {
    const delay = nextVectorRequest - performance.now();
    if (delay > 0) await sleep(Math.ceil(delay));
    nextVectorRequest = performance.now() + vectorIntervalMs;
    const row = { id: item.id, group: item.group, kind: item.kind };
    rows.push(row);
    try {
      const result = await runtime.compareReranking(username, item.question, library, AbortSignal.timeout(135_000));
      validate(result, library);
      Object.assign(row, result);
      row.healthy = result.retrieval.mode === 'hybrid' && result.retrieval.degraded === false;
      row.candidateScore = score(result.candidates, item.expected, documents, 20);
      row.baselineScore = score(result.baseline, item.expected, documents, 5);
      row.treatmentScore = score(result.treatment, item.expected, documents, 5);
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
    }
    onProgress(rows.length, cases.length);
  }
  return rows;
}

function aggregate(rows) {
  const positive = rows.filter((row) => row.candidateScore !== null);
  const average = (get) => positive.length ? positive.reduce((sum, row) => sum + get(row), 0) / positive.length : null;
  const p95 = (key) => {
    const times = rows.map((row) => row[key]).sort((left, right) => left - right);
    return times.length ? times[Math.ceil(times.length * 0.95) - 1] : null;
  };
  return {
    pairs: rows.length, positive: positive.length, negative: rows.length - positive.length,
    candidateRecallAt20: average((row) => row.candidateScore.recall),
    baseline: { recallAt5: average((row) => row.baselineScore.recall), mrrAt5: average((row) => row.baselineScore.mrr), p95Ms: p95('baselineMs'),
      negativeNonempty: rows.filter((row) => row.candidateScore === null && row.baseline.length).length },
    treatment: { recallAt5: average((row) => row.treatmentScore.recall), mrrAt5: average((row) => row.treatmentScore.mrr), p95Ms: p95('treatmentMs'),
      negativeNonempty: rows.filter((row) => row.candidateScore === null && row.treatment.length).length },
  };
}

export function summarizeRerank(rows) {
  const summarize = (selected) => {
    const responses = selected.filter((row) => !row.error);
    const healthy = responses.filter((row) => row.healthy);
    return {
      requested: selected.length, errors: selected.filter((row) => row.error).length,
      statuses: Object.fromEntries(statuses.map((status) => [status, responses.filter((row) => row.rerankStatus === status).length])),
      all: aggregate(responses), healthy: aggregate(healthy),
      applied: aggregate(responses.filter((row) => row.rerankStatus === 'applied')),
      healthyApplied: aggregate(healthy.filter((row) => row.rerankStatus === 'applied')),
    };
  };
  return {
    definitions: {
      relevance: 'Each expected evidence group matches its document title and all anchors in one source; recall averages per positive case.',
      candidateRecallAt20: 'Evidence-group recall in the shared first-stage candidates, at rank 20.',
      paired: 'Both arms use the same successful cases; negative cases are excluded from recall and MRR but included in latency.',
      latency: 'Nearest-rank P95 of runtime-reported internal server time; treatment includes the shared first stage.',
      healthy: 'Hybrid retrieval without degradation; applied subsets distinguish real reranking from fallback or skipped.',
    },
    overall: summarize(rows),
    byIntent: Object.fromEntries(intents.map((intent) => [intent, summarize(rows.filter((row) => row.intent === intent))])),
    unclassifiedErrors: rows.filter((row) => row.error && !intents.includes(row.intent)).length,
  };
}
