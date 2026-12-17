import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { createPool } from '../src/database/postgres.ts';

export async function testDatabase(t: TestContext) {
  const connectionString = process.env.TEST_POSTGRES_URL;
  if (!connectionString) throw new Error('Set TEST_POSTGRES_URL to a PostgreSQL database for integration tests');
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const pool = createPool(connectionString);
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await pool.end();
    throw error;
  }
  t.after(async () => {
    try {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  return { connectionString, schema };
}
