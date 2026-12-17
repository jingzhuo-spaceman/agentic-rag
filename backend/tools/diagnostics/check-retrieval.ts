import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openRouterEmbeddings } from '../../src/integrations/models.ts';
import { ENGINEERING, openStore, sampleSources } from './store.ts';
import { vectorClient } from '../../src/integrations/chroma.ts';

const sources = sampleSources();
const semantic = process.argv.includes('--openrouter');
let model = 'fixed';
let embeddings: number[][];
let queryVector: number[];

if (semantic) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  const configuredModel = process.env.EMBEDDING_MODEL;
  if (!apiKey || !configuredModel) throw new Error('Set OPENROUTER_API_KEY and EMBEDDING_MODEL first');
  model = configuredModel;
  [queryVector, ...embeddings] = await openRouterEmbeddings([
    '系统更新后检索服务没启动，怎样让它恢复运行？',
    ...sources.map(({ section, text }) => `${section}\n${text}`),
  ], { apiKey, model });
} else {
  embeddings = sources.map((_, row) => sources.map((_, column) => Number(row === column)));
  queryVector = embeddings[0];
}

const fingerprint = createHash('sha256').update(JSON.stringify([model, embeddings[0].length, sources]))
  .digest('hex').slice(0, 16);
const collection = `p0_${semantic ? 'semantic' : 'fixed'}_${fingerprint}`;
const client = vectorClient();
if (!process.argv.includes('--verify-only')) {
  const index = await client.getOrCreateCollection({ name: collection, embeddingFunction: null });
  await index.upsert({ ids: sources.map(({ id }) => id), metadatas: sources.map(({ library }) => ({ library })), embeddings });
  const store = openStore(process.env.DATA_DIR ?? '.data');
  try {
    store.replaceSample(sources);
  } finally {
    store.close();
  }
}

const index = await client.getCollection({ name: collection });
for (const [library, expected] of [[ENGINEERING, [sources[0].id]], ['general', []]] as const) {
  const result = await index.query({ queryEmbeddings: [queryVector], where: { library }, nResults: 1 });
  assert.deepEqual(result.ids[0] ?? [], expected);
}
const store = openStore(process.env.DATA_DIR ?? '.data');
try {
  assert.equal(store.search('E102 怎么处理', ENGINEERING)[0]?.id, sources[0].id);
  assert.equal(store.read(sources[0].id, ENGINEERING)?.section, sources[0].section);
} finally {
  store.close();
}
console.log(`${collection}: ${sources.length} sources, ${queryVector.length} dimensions, Chroma filtering and SQLite lookup passed`);
