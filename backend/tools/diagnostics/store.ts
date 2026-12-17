import { readFileSync } from 'node:fs';
import { createPool, transaction } from '../../src/database/postgres.ts';
import { keywordQuery, words } from '../../src/retrieval/keywords.ts';
import { bm25Ranking } from '../../src/retrieval/bm25.ts';

export type Source = { id: string; library: string; title: string; section: string; text: string };
export const ENGINEERING = 'engineering';

export function sampleSources(): Source[] {
  const markdown = readFileSync(new URL('../../fixtures/e102.md', import.meta.url), 'utf8');
  const [heading, ...sections] = markdown.trim().split(/^##\s+/m);
  const title = heading.trim().replace(/^#\s+/, '');
  return sections.map((section, index) => {
    const newline = section.indexOf('\n');
    return {
      id: `e102-${index + 1}`,
      library: ENGINEERING,
      title,
      section: section.slice(0, newline).trim(),
      text: section.slice(newline + 1).trim(),
    };
  });
}

export async function openStore(connectionString?: string, schema?: string) {
  const pool = createPool(connectionString, schema);
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diagnostic_sources (
        id TEXT PRIMARY KEY, library TEXT NOT NULL, title TEXT NOT NULL,
        section TEXT NOT NULL, text TEXT NOT NULL, search_vector TSVECTOR NOT NULL
      );
      CREATE INDEX IF NOT EXISTS diagnostic_sources_search_idx ON diagnostic_sources USING GIN (search_vector);
    `);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    async replaceSample(sources: readonly Source[]) {
      await transaction(pool, async (db) => {
        await db.query('DELETE FROM diagnostic_sources');
        for (const source of sources) {
          await db.query(`
            INSERT INTO diagnostic_sources (id, library, title, section, text, search_vector)
            VALUES ($1, $2, $3, $4, $5, to_tsvector('simple', $6))
          `, [source.id, source.library, source.title, source.section, source.text,
            words(`${source.section}\n${source.text}`).join(' ')]);
        }
      });
    },
    async search(query: string, library: string): Promise<Source[]> {
      const { match, terms, codes } = keywordQuery(query);
      if (!match) return [];
      const result = await pool.query<Source>(`
        WITH corpus AS NOT MATERIALIZED (
          SELECT id, library, title, section, text, search_vector AS search FROM diagnostic_sources WHERE library = $2
        ), matches AS (
          SELECT id,search FROM corpus WHERE search @@ to_tsquery('simple', $1)
        ), query_terms AS (
          SELECT tsvector_to_array(to_tsvector('simple', $3)) AS lexemes
        ), ${bm25Ranking}
        SELECT c.id,c.library,c.title,c.section,c.text FROM bm25_scores s JOIN corpus c ON c.id=s.id
        WHERE ($4::text IS NULL OR c.search @@ to_tsquery('simple', $4))
        ORDER BY s.score DESC NULLS LAST,c.id LIMIT 5
      `, [match, library, terms, codes]);
      return result.rows;
    },
    async read(id: string, library: string): Promise<Source | undefined> {
      const result = await pool.query<Source>(
        'SELECT id, library, title, section, text FROM diagnostic_sources WHERE id = $1 AND library = $2',
        [id, library],
      );
      return result.rows[0];
    },
    close() {
      return pool.end();
    },
  };
}
