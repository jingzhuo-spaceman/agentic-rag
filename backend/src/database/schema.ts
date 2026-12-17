export const schema = `
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    digest TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users(username), expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS registration_invites (
    username TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS libraries (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
  INSERT OR IGNORE INTO libraries VALUES ('general', '全员库'), ('engineering', '工程库');
  CREATE TABLE IF NOT EXISTS access (
    username TEXT REFERENCES users(username), library TEXT REFERENCES libraries(id),
    role TEXT NOT NULL CHECK(role IN ('reader', 'admin')), PRIMARY KEY (username, library)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY, library TEXT NOT NULL REFERENCES libraries(id), key TEXT NOT NULL,
    title TEXT NOT NULL, current_version_id TEXT REFERENCES versions(id),
    withdrawn INTEGER NOT NULL DEFAULT 0 CHECK(withdrawn IN (0, 1)), UNIQUE(library, key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS versions (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
    digest TEXT NOT NULL, filename TEXT NOT NULL, storage_name TEXT NOT NULL UNIQUE,
    format TEXT NOT NULL CHECK(format IN ('md', 'pdf')),
    state TEXT NOT NULL CHECK(state IN ('queued','processing','ready','published','superseded','failed')),
    base_version_id TEXT REFERENCES versions(id), attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, next_run INTEGER NOT NULL DEFAULT 0, error TEXT,
    batch_id TEXT, UNIQUE(document_id, digest, format)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS queued_versions ON versions(state, next_run, created_at);
  CREATE TABLE IF NOT EXISTS chunks (
    id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES versions(id),
    position INTEGER NOT NULL, section TEXT NOT NULL, text TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS chunks_by_version ON chunks(version_id, position);
  CREATE VIRTUAL TABLE IF NOT EXISTS p1_fts USING fts5(id UNINDEXED, words);
  CREATE TABLE IF NOT EXISTS vector_progress (
    index_id TEXT NOT NULL, chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
    PRIMARY KEY(index_id, chunk_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS answer_runs (
    id TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES users(username), created_at INTEGER NOT NULL,
    feedback TEXT CHECK(feedback IN ('helpful','incorrect','missing_evidence'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_pdfs (version_id TEXT PRIMARY KEY REFERENCES versions(id)) STRICT;
`;
