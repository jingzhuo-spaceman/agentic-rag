import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { importSqlite } from './sqlite-import.ts';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';

const dataDir = process.env.DATA_DIR ?? '.data';
const source = new DatabaseSync(resolve(dataDir, 'p1.sqlite'), { readOnly: true });
source.close();
const store = await KnowledgeStore.open(dataDir);
try {
  await importSqlite(dataDir);
  console.log('SQLite import complete.');
} finally {
  await store.close();
}
