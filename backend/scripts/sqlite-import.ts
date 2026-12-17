import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { createPool, transaction } from '../src/database/postgres.ts';
import { words } from '../src/retrieval/keywords.ts';

const tables = {
  users: ['username', 'salt', 'password_hash'],
  sessions: ['digest', 'username', 'expires_at'],
  registration_invites: ['username', 'digest', 'expires_at'],
  libraries: ['id', 'name'],
  access: ['username', 'library', 'role'],
  documents: ['id', 'library', 'key', 'title', 'current_version_id', 'withdrawn'],
  versions: ['id', 'document_id', 'digest', 'filename', 'storage_name', 'format', 'state',
    'base_version_id', 'attempts', 'created_at', 'next_run', 'error', 'batch_id'],
  chunks: ['id', 'version_id', 'position', 'section', 'text'],
  vector_progress: ['index_id', 'chunk_id'],
  answer_runs: ['id', 'username', 'created_at', 'feedback'],
  local_pdfs: ['version_id'],
} as const;

export async function importSqlite(dataDir: string, options: { connectionString?: string; schema?: string } = {}) {
  const source = new DatabaseSync(resolve(dataDir, 'p1.sqlite'), { readOnly: true });
  try {
    source.exec('BEGIN');
    try {
      const violations = source.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw new Error('SQLite foreign key validation failed');
      const pool = createPool(options.connectionString, options.schema);
      try {
        await transaction(pool, async (db) => {
          await db.query(`LOCK TABLE ${Object.keys(tables).join(', ')} IN ACCESS EXCLUSIVE MODE`);
          for (const table of Object.keys(tables).filter((name) => name !== 'libraries')) {
            if ((await db.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount) {
              throw new Error(`PostgreSQL destination is not empty: ${table}`);
            }
          }
          const libraryRows = source.prepare('SELECT id, name FROM libraries').all();
          const existing = await db.query('SELECT id, name FROM libraries');
          for (const library of existing.rows) {
            if (!['general', 'engineering'].includes(library.id) ||
                !libraryRows.some((row) => row.id === library.id && row.name === library.name)) {
              throw new Error('PostgreSQL destination has unexpected libraries');
            }
          }
          await db.query('SET CONSTRAINTS ALL DEFERRED');
          for (const [table, columns] of Object.entries(tables)) {
            const order = table === 'versions' ? ' ORDER BY rowid' : '';
            const statement = source.prepare(`SELECT ${columns.join(', ')} FROM ${table}${order}`);
            statement.setReadBigInts(true);
            const rows = statement.iterate();
            for (const row of rows) {
              if (table === 'libraries' && existing.rows.some((library) => library.id === row.id)) continue;
              const values = columns.map((column) => row[column]);
              const placeholders = columns.map((_, index) => `$${index + 1}`);
              if (table === 'chunks') {
                values.push(words(`${row.section}\n${row.text}`).join(' '));
                await db.query(`INSERT INTO chunks (${columns.join(', ')}, search) VALUES (${placeholders.join(', ')}, to_tsvector('simple', $6))`, values);
              } else {
                await db.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`, values);
              }
            }
          }
          await db.query('SET CONSTRAINTS ALL IMMEDIATE');
        });
      } finally {
        await pool.end();
      }
    } finally {
      source.exec('ROLLBACK');
    }
  } finally {
    source.close();
  }
}
