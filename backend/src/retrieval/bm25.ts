// The caller supplies a visible corpus, its full-text matches, and normalized query lexemes.
// Use one chunk as the ranking unit, with k1 = 1.2, b = 0.75 and positive BM25 IDF.
export const bm25Ranking = `
  corpus_stats AS (
    SELECT count(*)::float8 AS size, avg((
      SELECT coalesce(sum(cardinality(term.positions)), 0) FROM unnest(c.search) AS term
    ))::float8 AS average_length FROM corpus c
  ), matched_terms AS (
    SELECT m.id, term.frequency, term.chunk_length,
      count(*) OVER (PARTITION BY term.lexeme)::float8 AS document_frequency
    FROM matches m CROSS JOIN query_terms q
    CROSS JOIN LATERAL (
      SELECT lexeme, cardinality(positions) AS frequency,
        sum(cardinality(positions)) OVER ()::float8 AS chunk_length
      FROM unnest(m.search)
    ) term
    WHERE term.lexeme = ANY(q.lexemes)
  ), bm25_scores AS (
    SELECT id, sum(
      ln(1 + (size - document_frequency + 0.5) / (document_frequency + 0.5)) *
      (2.2 * frequency) / (frequency + 1.2 * (0.25 + 0.75 * chunk_length / NULLIF(average_length, 0)))
    ) AS score
    FROM matched_terms CROSS JOIN corpus_stats
    GROUP BY id
  )`;
