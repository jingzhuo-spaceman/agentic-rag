import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ftsMatch, words } from '../../src/retrieval/keywords.ts';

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

export function openStore(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(resolve(dataDir, 'p0.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY, library TEXT NOT NULL, title TEXT NOT NULL,
      section TEXT NOT NULL, text TEXT NOT NULL
    ) STRICT;
    CREATE VIRTUAL TABLE IF NOT EXISTS source_fts USING fts5(id UNINDEXED, words);
  `);
  const insert = db.prepare('INSERT INTO sources VALUES (?, ?, ?, ?, ?)');
  const index = db.prepare('INSERT INTO source_fts VALUES (?, ?)');
  const search = db.prepare(`
    SELECT s.* FROM source_fts JOIN sources s ON s.id = source_fts.id
    WHERE source_fts MATCH ? AND s.library = ?
    ORDER BY bm25(source_fts), s.id LIMIT 5
  `);
  const read = db.prepare('SELECT * FROM sources WHERE id = ? AND library = ?');
  return {
    replaceSample(sources: readonly Source[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM source_fts; DELETE FROM sources;');
        for (const source of sources) {
          insert.run(source.id, source.library, source.title, source.section, source.text);
          index.run(source.id, words(`${source.section}\n${source.text}`).join(' '));
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    search(query: string, library: string): Source[] {
      const match = ftsMatch(query);
      return match ? search.all(match, library) as Source[] : [];
    },
    read(id: string, library: string): Source | undefined {
      return read.get(id, library) as Source | undefined;
    },
    close() {
      db.close();
    },
  };
}
