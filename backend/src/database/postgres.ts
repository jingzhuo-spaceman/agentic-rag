import { Pool } from 'pg';
import type { PoolClient } from 'pg';

export function createPool(connectionString = process.env.DATABASE_URL, schema?: string) {
  if (!connectionString) throw new Error('Set DATABASE_URL to a PostgreSQL connection URL');
  if (schema !== undefined) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid PostgreSQL schema');
    const url = new URL(connectionString);
    const options = url.searchParams.get('options');
    url.searchParams.set('options', [options, `-c search_path=${schema}`].filter(Boolean).join(' '));
    connectionString = url.href;
  }
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  pool.on('error', (error) => console.error('Idle PostgreSQL connection failed', error.message));
  return pool;
}

export async function transaction<T>(pool: Pool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    db.release(discard);
  }
}
