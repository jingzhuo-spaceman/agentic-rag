import { createHash } from 'node:crypto';
import type { Collection, Where } from 'chromadb';
import { openRouterEmbeddings } from '../integrations/models.ts';
import type { KnowledgeStore, VectorScope } from '../database/knowledge-store.ts';
import { vectorClient } from '../integrations/chroma.ts';

type Embed = (texts: readonly string[], signal?: AbortSignal) => Promise<number[][]>;

export function createVectorIndex(
  store: KnowledgeStore,
  config: { apiKey: string; model: string; namespace: string },
  embed?: Embed,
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

  function collection() {
    opening ??= client.getOrCreateCollection({
      name, embeddingFunction: null, configuration: { hnsw: { space: 'cosine' } },
    }).finally(() => { opening = undefined; });
    return opening;
  }

  async function syncBatch() {
    const index = await collection();
    const batch = await store.vectorBatch(index.id);
    if (batch.length === 0) return;
    const embeddings = await documents(batch.map(({ title, section, text }) => `${title}\n${section}\n${text}`));
    const ids = batch.map(({ id }) => id);
    await index.upsert({ ids, metadatas: batch.map(({ library, version }) => ({ library, version })), embeddings });
    await store.markVectors(index.id, ids);
  }

  return {
    sync() {
      syncing ??= syncBatch().finally(() => { syncing = undefined; });
      return syncing;
    },
    waitForIdle: () => syncing,
    async query(question: string, scope: readonly VectorScope[], signal?: AbortSignal) {
      if (!scope.length) return [];
      signal?.throwIfAborted();
      const index = await collection();
      if (await store.vectorsPending(index.id, scope)) throw new Error('Vector indexing is pending');
      const [embedding] = await queries([question], signal);
      signal?.throwIfAborted();
      const where: Where = { $and: [
        { library: { $in: [...new Set(scope.map(({ library }) => library))] } },
        { version: { $in: scope.map(({ version }) => version) } },
      ] };
      const result = await index.query({ queryEmbeddings: [embedding], nResults: 15, where, include: ['distances'] });
      signal?.throwIfAborted();
      const ids = result.ids[0] ?? [];
      const distances = result.distances?.[0] ?? [];
      return ids.filter((_, i) => typeof distances[i] === 'number' && distances[i] <= 0.7);
    },
  };
}
