import { timingSafeEqual } from 'node:crypto';
import type { RerankStatus, RetrievalMode } from '../retrieval/retrieve.ts';
import type { PlanOutcome } from '../answers/agent.ts';

export type AnswerStrategy = 'baseline' | 'agent';
export type AnswerStatus = 'answered' | 'direct_reply' | 'insufficient' | 'clarification_required' | 'generation_unavailable';
type Transport = 'json' | 'sse';
type Worker = 'ingestion' | 'vector';
type Stage = 'search' | 'agent' | 'model_plan' | 'model_decide' | 'model_generate';
export type FailureReason = 'cancelled' | 'timeout' | 'invalid_output' | 'unavailable' | 'forbidden' | 'internal';
type LogWriter = (entry: Record<string, unknown>) => void;

export class OperationalError extends Error {
  readonly reason: 'timeout' | 'invalid_output' | 'unavailable';

  constructor(reason: OperationalError['reason'], message: string) {
    super(message);
    this.reason = reason;
  }
}

export function failureReason(error: unknown, signal?: AbortSignal): FailureReason {
  if (signal?.aborted) error = signal.reason;
  if (error instanceof OperationalError) return error.reason;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof Error && error.name === 'AbortError') return 'cancelled';
  return 'internal';
}

export function authorizedScrape(token: string, header?: string) {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

const bounds = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 45, 60, 120];
type Labels = Record<string, string>;
const labelString = (labels: Labels) => Object.entries(labels).map(([key, value]) => `${key}="${value}"`).join(',');
const secondsSince = (started: number) => (performance.now() - started) / 1000;

// Only fixed metric names and bounded labels are supplied by the methods below.
class Series {
  private readonly samples = new Map<string, { value: number; count: number; buckets: number[] }>();
  private readonly name: string;
  private readonly type: 'counter' | 'gauge' | 'histogram';

  constructor(name: string, type: Series['type']) {
    this.name = name;
    this.type = type;
  }

  add(labels: Labels, value = 1) { this.sample(labels).value += value; }
  set(labels: Labels, value: number) { this.sample(labels).value = value; }
  observe(labels: Labels, value: number) {
    const sample = this.sample(labels);
    sample.count++;
    sample.value += value;
    bounds.forEach((bound, i) => { if (value <= bound) sample.buckets[i]++; });
  }

  private sample(labels: Labels) {
    const key = labelString(labels);
    let sample = this.samples.get(key);
    if (!sample) {
      sample = { value: 0, count: 0, buckets: this.type === 'histogram' ? bounds.map(() => 0) : [] };
      this.samples.set(key, sample);
    }
    return sample;
  }

  *render() {
    if (!this.samples.size) return;
    yield `# TYPE ${this.name} ${this.type}`;
    for (const [key, sample] of this.samples) {
      const labels = key ? `{${key}}` : '';
      if (this.type !== 'histogram') {
        yield `${this.name}${labels} ${sample.value}`;
        continue;
      }
      const bucket = (le: number | '+Inf', value: number) => `${this.name}_bucket{${key ? `${key},` : ''}le="${le}"} ${value}`;
      for (const [index, bound] of bounds.entries()) yield bucket(bound, sample.buckets[index]);
      yield bucket('+Inf', sample.count);
      yield `${this.name}_sum${labels} ${sample.value}`;
      yield `${this.name}_count${labels} ${sample.count}`;
    }
  }
}

export class Observability {
  private readonly writeLog?: LogWriter;
  private readonly answerRequests = new Series('rag_answer_requests_total', 'counter');
  private readonly answerInFlight = new Series('rag_answer_in_flight', 'gauge');
  private readonly answerDuration = new Series('rag_answer_duration_seconds', 'histogram');
  private readonly firstProgress = new Series('rag_answer_first_progress_seconds', 'histogram');
  private readonly stageDuration = new Series('rag_answer_stage_duration_seconds', 'histogram');
  private readonly stageErrors = new Series('rag_answer_stage_errors_total', 'counter');
  private readonly retrievals = new Series('rag_retrieval_total', 'counter');
  private readonly reranks = new Series('rag_rerank_total', 'counter');
  private readonly rerankFailures = new Series('rag_rerank_failures_total', 'counter');
  private readonly indexEnabled = new Series('rag_index_enabled', 'gauge');
  private readonly indexBatches = new Series('rag_index_batches_total', 'counter');
  private readonly indexDuration = new Series('rag_index_batch_duration_seconds', 'histogram');
  private readonly indexItems = new Series('rag_index_items_total', 'counter');
  private readonly indexPending = new Series('rag_index_backlog', 'gauge');
  private readonly indexOldest = new Series('rag_index_oldest_pending_timestamp_seconds', 'gauge');
  private readonly indexLastOk = new Series('rag_index_last_success_timestamp_seconds', 'gauge');

  constructor(writeLog?: LogWriter) { this.writeLog = writeLog; }

  private log(entry: Record<string, unknown>) {
    try { this.writeLog?.({ timestamp: new Date().toISOString(), ...entry }); } catch { /* Telemetry must not break requests. */ }
  }

  startAnswer(requestId: string, transport: Transport, strategy: AnswerStrategy) {
    const started = performance.now();
    const context = { requestId, transport, strategy };
    let finished = false;
    let progressSeen = false;
    this.answerInFlight.add({ transport });
    this.log({ event: 'answer.request', ...context });
    return {
      progress: () => {
        if (transport !== 'sse' || progressSeen) return;
        progressSeen = true;
        this.firstProgress.observe({ strategy }, secondsSince(started));
      },
      measure: async <T>(stage: Stage, attempt: number, signal: AbortSignal, operation: () => Promise<T>,
        resultReason?: (result: T) => FailureReason | undefined) => {
        const step = performance.now();
        let reason: FailureReason | undefined;
        try {
          const result = await operation();
          reason = resultReason?.(result);
          return result;
        } catch (error) {
          reason = failureReason(error, signal);
          throw error;
        } finally {
          const durationSeconds = secondsSince(step);
          const outcome = reason === 'cancelled' ? 'cancelled' : reason ? 'failed' : 'succeeded';
          this.stageDuration.observe({ strategy, stage, outcome }, durationSeconds);
          if (reason) this.stageErrors.add({ stage, reason });
          this.log({ event: 'answer.stage', ...context, stage, attempt, outcome, reason, durationSeconds });
        }
      },
      retrieval: (requestedMode: RetrievalMode, actualMode: RetrievalMode, reason?: FailureReason) => {
        const outcome = reason ? 'degraded' : 'succeeded';
        this.retrievals.add({ mode: requestedMode, outcome });
        this.log({ event: 'answer.retrieval', ...context, requestedMode, actualMode, outcome, reason });
      },
      plan: (action: PlanOutcome) => this.log({ event: 'answer.plan', ...context, action }),
      finish: (outcome: AnswerStatus | 'cancelled' | 'failed', reason?: FailureReason) => {
        if (finished) return;
        finished = true;
        const durationSeconds = secondsSince(started);
        this.answerInFlight.add({ transport }, -1);
        this.answerRequests.add({ transport, strategy, outcome });
        this.answerDuration.observe({ transport, strategy }, durationSeconds);
        this.log({ event: 'answer.complete', ...context, outcome, reason, durationSeconds });
      },
    };
  }

  rerank(outcome: RerankStatus, reason?: FailureReason) {
    this.reranks.add({ outcome });
    if (outcome === 'fallback' && reason) this.rerankFailures.add({ reason });
  }

  index(worker: Worker, enabled: boolean) { this.indexEnabled.set({ worker }, Number(enabled)); }

  batch(worker: Worker, data: { batchRunId: string; outcome: 'succeeded' | 'failed' | 'pending' | 'cancelled';
    durationSeconds: number; items: number; reason?: string }) {
    const { outcome, durationSeconds, items } = data;
    this.indexBatches.add({ worker, outcome });
    this.indexDuration.observe({ worker, outcome }, durationSeconds);
    if (outcome === 'succeeded') {
      this.indexItems.add({ worker }, items);
      this.indexLastOk.set({ worker }, Date.now() / 1000);
    }
    this.log({ event: 'index.batch', worker, ...data });
  }

  backlog(worker: Worker, pending: number, oldestTimestampSeconds = 0) {
    this.indexPending.set({ worker }, pending);
    this.indexOldest.set({ worker }, oldestTimestampSeconds);
  }

  render() {
    return [this.answerRequests, this.answerInFlight, this.answerDuration, this.firstProgress, this.stageDuration,
      this.stageErrors, this.retrievals, this.reranks, this.rerankFailures, this.indexEnabled, this.indexBatches, this.indexDuration,
      this.indexItems, this.indexPending, this.indexOldest, this.indexLastOk]
      .flatMap((series) => [...series.render()]).join('\n') + '\n';
  }
}

export type AnswerTrace = ReturnType<Observability['startAnswer']>;
