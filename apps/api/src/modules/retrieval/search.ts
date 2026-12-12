import type { UserTx } from '../../db/withUser.js';

/**
 * Hybrid retrieval (PLAN.md §12 step 4, D7). Runs inside the caller's `withUser` transaction, so
 * RLS confines every row to the caller; the statement also filters on the user explicitly.
 *
 * Searchability rule (§5, D3): a chunk is searchable only if its version is its document's
 * `current_version_id` AND it was embedded with the configured model. Superseded, cancelled,
 * failed and still-processing versions never match: their chunks either do not exist or are not
 * the current version.
 *
 * Retrieval scores rank candidates; they are never treated as proof that a question is
 * answerable (D7).
 */
export interface HybridSearchParams {
  queryVector: readonly number[];
  /** Text for full-text search (the standalone query). */
  queryText: string;
  embeddingModel: string;
  /** Candidates taken from each retriever (50). */
  candidates: number;
  /** Chunks kept after fusion (10). */
  topK: number;
  /** RRF constant (60). */
  rrfK: number;
}

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  versionId: string;
  versionNo: number;
  documentTitle: string;
  kind: 'text' | 'table';
  pageStart: number;
  pageEnd: number;
  rrfScore: number;
  /** 1-based rank among vector candidates, or null if not a vector candidate. */
  vectorRank: number | null;
  /** Cosine similarity (1 − cosine distance), when a vector candidate. */
  similarity: number | null;
  /** 1-based rank among full-text candidates, or null. */
  ftsRank: number | null;
  ftsScore: number | null;
}

export interface HybridSearchResult {
  chunks: RetrievedChunk[];
  vectorCandidates: number;
  ftsCandidates: number;
  /** Best cosine similarity among vector candidates; null when there were none. */
  bestSimilarity: number | null;
}

interface Row {
  vec_count: number;
  fts_count: number;
  best_similarity: number | null;
  chunk_id: string | null;
  document_id: string;
  version_id: string;
  version_no: number;
  title: string;
  kind: 'text' | 'table';
  page_start: number;
  page_end: number;
  rrf: number;
  vector_rank: number | null;
  similarity: number | null;
  fts_rank: number | null;
  fts_score: number | null;
}

/** Largest hnsw.ef_search pgvector accepts. */
const MAX_EF_SEARCH = 1000;

/**
 * Vector top-N (cosine, HNSW with iterative scan) and full-text top-N (`websearch_to_tsquery`,
 * `ts_rank_cd`) over the caller's current chunks, fused with reciprocal rank fusion:
 * score = Σ 1 / (k + rank) over the lists a chunk appears in. Ties break on chunk id, so the
 * order is deterministic. One SQL statement.
 */
export async function hybridSearch(
  tx: UserTx,
  params: HybridSearchParams,
): Promise<HybridSearchResult> {
  if (params.queryVector.length === 0 || !params.queryVector.every(Number.isFinite)) {
    throw new Error('query vector must be non-empty and finite');
  }
  // RLS filters rows after the index scan; iterative scan keeps scanning until enough rows pass
  // (pgvector >= 0.8, V12). relaxed_order may return slightly out-of-order rows, so vector rank
  // is recomputed from the exact distance below. Both settings are transaction-local.
  await tx.client.query(
    `SELECT pg_catalog.set_config('hnsw.iterative_scan', 'relaxed_order', true),
            pg_catalog.set_config('hnsw.ef_search', $1, true)`,
    [String(Math.min(MAX_EF_SEARCH, Math.max(40, params.candidates * 2)))],
  );

  const { rows } = await tx.client.query<Row>(
    `WITH q AS (
       SELECT websearch_to_tsquery('english', $5) AS query
     ),
     vec AS MATERIALIZED (
       SELECT c.id, c.embedding <=> $1::vector AS distance
         FROM public.chunks c
         JOIN public.documents d
           ON d.id = c.document_id AND d.user_id = c.user_id
          AND d.current_version_id = c.version_id
        WHERE c.user_id = $2 AND c.embedding_model = $3
        ORDER BY c.embedding <=> $1::vector
        LIMIT $4
     ),
     vec_ranked AS (
       SELECT id, distance, row_number() OVER (ORDER BY distance, id) AS rnk FROM vec
     ),
     fts AS MATERIALIZED (
       SELECT c.id, ts_rank_cd(c.tsv, q.query) AS score
         FROM public.chunks c
         JOIN public.documents d
           ON d.id = c.document_id AND d.user_id = c.user_id
          AND d.current_version_id = c.version_id
         CROSS JOIN q
        WHERE c.user_id = $2 AND c.embedding_model = $3 AND c.tsv @@ q.query
        ORDER BY score DESC, c.id
        LIMIT $4
     ),
     fts_ranked AS (
       SELECT id, score, row_number() OVER (ORDER BY score DESC, id) AS rnk FROM fts
     ),
     fused AS (
       SELECT COALESCE(v.id, f.id) AS id,
              v.rnk AS vector_rank, v.distance, f.rnk AS fts_rank, f.score AS fts_score,
              COALESCE(1.0 / ($6::int + v.rnk), 0) + COALESCE(1.0 / ($6::int + f.rnk), 0) AS rrf
         FROM vec_ranked v
         FULL OUTER JOIN fts_ranked f ON f.id = v.id
     ),
     top AS (
       SELECT * FROM fused ORDER BY rrf DESC, id LIMIT $7
     ),
     stats AS (
       SELECT (SELECT count(*) FROM vec)::int AS vec_count,
              (SELECT count(*) FROM fts)::int AS fts_count,
              (SELECT max(1 - distance) FROM vec)::float8 AS best_similarity
     )
     SELECT s.vec_count, s.fts_count, s.best_similarity,
            t.id AS chunk_id, c.document_id, c.version_id, dv.version_no, d.title, c.kind,
            c.page_start, c.page_end, t.rrf::float8 AS rrf, t.vector_rank::int AS vector_rank,
            (1 - t.distance)::float8 AS similarity, t.fts_rank::int AS fts_rank,
            t.fts_score::float8 AS fts_score
       FROM stats s
       LEFT JOIN top t ON true
       LEFT JOIN public.chunks c ON c.id = t.id
       LEFT JOIN public.documents d ON d.id = c.document_id
       LEFT JOIN public.document_versions dv ON dv.id = c.version_id
      ORDER BY t.rrf DESC NULLS LAST, t.id`,
    [
      `[${params.queryVector.join(',')}]`,
      tx.userId,
      params.embeddingModel,
      params.candidates,
      params.queryText,
      params.rrfK,
      params.topK,
    ],
  );

  const first = rows[0];
  const chunks: RetrievedChunk[] = rows
    .filter((r): r is Row & { chunk_id: string } => r.chunk_id !== null)
    .map((r) => ({
      chunkId: r.chunk_id,
      documentId: r.document_id,
      versionId: r.version_id,
      versionNo: r.version_no,
      documentTitle: r.title,
      kind: r.kind,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      rrfScore: r.rrf,
      vectorRank: r.vector_rank,
      similarity: r.vector_rank === null ? null : r.similarity,
      ftsRank: r.fts_rank,
      ftsScore: r.fts_score,
    }));
  return {
    chunks,
    vectorCandidates: first?.vec_count ?? 0,
    ftsCandidates: first?.fts_count ?? 0,
    bestSimilarity: first?.best_similarity ?? null,
  };
}

export interface ChunkBlock {
  index: number;
  page: number;
  text: string;
}

/** The blocks of the given chunks, in block order (RLS applies). */
export async function loadBlocks(
  tx: UserTx,
  chunkIds: readonly string[],
): Promise<Map<string, ChunkBlock[]>> {
  const out = new Map<string, ChunkBlock[]>();
  if (chunkIds.length === 0) return out;
  const { rows } = await tx.client.query<{
    chunk_id: string;
    block_index: number;
    page: number;
    text: string;
  }>(
    `SELECT chunk_id, block_index, page, text FROM public.chunk_blocks
      WHERE user_id = $1 AND chunk_id = ANY ($2::uuid[])
      ORDER BY chunk_id, block_index`,
    [tx.userId, chunkIds],
  );
  for (const r of rows) {
    const list = out.get(r.chunk_id) ?? [];
    list.push({ index: r.block_index, page: r.page, text: r.text });
    out.set(r.chunk_id, list);
  }
  return out;
}
