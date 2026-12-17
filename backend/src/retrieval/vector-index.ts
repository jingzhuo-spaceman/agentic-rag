import { createHash, randomUUID } from 'node:crypto';
import type { Collection, Where } from 'chromadb';
import { openRouterEmbeddings } from '../integrations/models.ts';
import type { KnowledgeStore, VectorScope } from '../database/knowledge-store.ts';
import { vectorClient } from '../integrations/chroma.ts';
import type { Observability } from '../runtime/observability.ts';
import { retrievalProfiles } from './intent.ts';

type Embed = (texts: readonly string[], signal?: AbortSignal) => Promise<number[][]>;

export function createVectorIndex(
  store: KnowledgeStore,
  config: { apiKey: string; model: string; namespace: string },
  embed?: Embed,
  observability?: Pick<Observability, 'batch' | 'backlog'>,
) {
  const client = vectorClient();
  const typedInputs = /^nvidia\/nemotron-3\.5-embed-/i.test(config.model);
  const documents = embed ?? ((texts: readonly string[]) => openRouterEmbeddings(texts, {
    ...config, inputType: typedInputs ? 'search_document' : undefined,
  }));
  const queries = embed ?? ((texts: readonly string[], signal?: AbortSignal) => openRouterEmbeddings(texts, {
    ...config, inputType: typedInputs ? 'search_query' : undefined,
  }, signal));
  const identity = typedInputs ? [config.namespace, config.model, 'search_document'] : [config.namespace, config.model];
  const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const name = `p2_${fingerprint.slice(0, 24)}`;
  let opening: Promise<Collection> | undefined;
  let syncing: Promise<void> | undefined;
  let lastIndexId: string | undefined;
  let backlogRevision = 0;
  let publishedRevision = 0;

  function collection() {
    opening ??= client.getOrCreateCollection({
      name, embeddingFunction: null, configuration: { hnsw: { space: 'cosine' } },
    }).finally(() => { opening = undefined; });
    return opening;
  }

  async function publishBacklog() {
    if (!observability) return;
    const revision = ++backlogRevision;
    try {
      const { pending, oldestTimestampMs } = await store.vectorBacklog(lastIndexId);
      if (revision > publishedRevision) {
        observability.backlog('vector', pending, oldestTimestampMs === null ? undefined : oldestTimestampMs / 1000);
        publishedRevision = revision;
      }
      return pending;
    } catch { /* Telemetry must not affect indexing. */ }
  }

  async function publishBatch(ids: readonly string[], reason: string | undefined, durationSeconds: number) {
    if (!observability) return;
    let current = ids.length;
    try {
      if (ids.length) current = await store.currentVectorItemCount(ids);
    } catch { /* Keep the original outcome if eligibility cannot be verified. */ }
    const obsolete = ids.length > 0 && current === 0;
    const outcome = obsolete ? 'cancelled' : reason ? 'failed' : 'succeeded';
    try {
      observability.batch('vector', {
        batchRunId: randomUUID(), outcome, durationSeconds,
        items: outcome === 'succeeded' ? current : ids.length, reason: obsolete ? 'batch_no_longer_current' : reason,
      });
    } catch { /* Telemetry must not affect indexing. */ }
  }

  async function syncBatch() {
    const startedAt = performance.now();
    let ids: string[] = [];
    let reason: string | undefined = 'collection_unavailable';
    try {
      const index = await collection();
      lastIndexId = index.id;
      reason = undefined;
      const batch = await store.vectorBatch(index.id);
      if (batch.length === 0) return;
      ids = batch.map(({ id }) => id);
      reason = 'embedding_failed';
      const embeddings = await documents(batch.map(({ title, section, text }) => `${title}\n${section}\n${text}`));
      reason = 'upsert_failed';
      await index.upsert({ ids, metadatas: batch.map(({ library, version }) => ({ library, version })), embeddings });
      reason = 'progress_write_failed';
      await store.markVectors(index.id, ids);
      reason = undefined;
    } finally {
      const durationSeconds = (performance.now() - startedAt) / 1000;
      const pending = await publishBacklog();
      if (ids.length || (reason === 'collection_unavailable' && (pending ?? 0) > 0)) {
        await publishBatch(ids, reason, durationSeconds);
      }
    }
  }

  return {
    sync() {
      if (syncing) {
        void publishBacklog();
      } else {
        syncing = syncBatch().finally(() => { syncing = undefined; });
      }
      return syncing;
    },
    waitForIdle: () => syncing,
    async query(question: string, scope: readonly VectorScope[], signal?: AbortSignal, limit: number = retrievalProfiles.balanced.vectorLimit) {
      if (!scope.length) return [];
      signal?.throwIfAborted();
      const index = await collection();
      signal?.throwIfAborted();
      if (await store.vectorsPending(index.id, scope)) throw new Error('Vector indexing is pending');
      const [embedding] = await queries([question], signal);
      signal?.throwIfAborted();
      const where: Where = { $and: [
        { library: { $in: [...new Set(scope.map(({ library }) => library))] } },
        { version: { $in: scope.map(({ version }) => version) } },
      ] };
      const result = await index.query({ queryEmbeddings: [embedding], nResults: limit, where, include: ['distances'] });
      signal?.throwIfAborted();
      const ids = result.ids[0] ?? [];
      const distances = result.distances?.[0] ?? [];
      return ids.filter((_, i) => typeof distances[i] === 'number' && distances[i] <= 0.7);
    },
  };
}
