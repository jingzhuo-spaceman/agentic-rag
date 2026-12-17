import { samples } from '../fixtures/demo-documents.ts';
import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createWorker } from '../src/documents/ingestion-worker.ts';

const store = new KnowledgeStore(process.env.DATA_DIR ?? '.data');
try {
  store.createUser('member', 'local-member-p1', { general: 'reader' });
  store.createUser('engineer', 'local-engineer-p1', { general: 'reader', engineering: 'reader' });
  store.createUser('admin', 'local-admin-p1', { general: 'admin', engineering: 'admin' });

  const worker = createWorker(store);
  for (const sample of samples) {
    for (const [index, content] of sample.versions.entries()) {
      const version = store.upload({
        library: sample.library, key: sample.key, title: sample.title, format: 'md',
        filename: `${sample.key}-v${index + 1}.md`, bytes: Buffer.from(content),
      });
      while (store.version(version.id)?.state === 'queued' && await worker.tick()) {}
      const current = store.version(version.id);
      if (current?.state === 'ready') store.publish(version.id);
      else if (current?.state !== 'published' && current?.state !== 'superseded') {
        throw new Error(`Sample ${sample.key} did not finish: ${current?.state}`);
      }
    }
  }
  console.log(`Seeded ${samples.length} synthetic documents and the member, engineer, admin accounts.`);
} finally {
  store.close();
}
