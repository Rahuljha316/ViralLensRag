import type { IngestErrorCode } from '@app/shared';
import type { UserTx } from '../../db/withUser.js';
import { redactMessagesCitingVersions, redactQuotes } from '../documents/redaction.js';
import { lockUserSources } from '../documents/repository.js';
import type { JobSender } from '../jobs/boss.js';
import type { ChunkDraft } from './text/chunker.js';

/**
 * Ingestion state changes (PLAN.md §10–11). Each function runs inside the caller's `withUser`
 * transaction, so RLS confines it to the job's user. Long work (reading, parsing, embedding)
 * happens between transactions; no transaction is held open across it.
 */

/** Versions an ingest job may (still) work on. */
const CLAIMABLE = ['queued', 'processing'];

export interface ClaimedVersion {
  versionId: string;
  documentId: string;
  storageKey: string | null;
  sizeBytes: number;
  title: string;
  /** Time since the version was uploaded, by the database clock. */
  ageMs: number;
}

/**
 * Step 1: loads the version and marks it `processing`. Returns null when there is nothing to do:
 * the version (or its document) is gone, or it is no longer queued/processing (cancelled by a
 * newer upload, already ready from an earlier attempt, failed). Re-marking a `processing`
 * version refreshes its `updated_at`, so a retried job is not mistaken for a stale one.
 */
export async function claimVersion(tx: UserTx, versionId: string): Promise<ClaimedVersion | null> {
  const { rows } = await tx.client.query<{
    id: string;
    document_id: string;
    status: string;
    storage_key: string | null;
    size_bytes: string;
    title: string;
    age_ms: string;
  }>(
    `SELECT v.id, v.document_id, v.status, v.storage_key, v.size_bytes::text, d.title,
            (EXTRACT(EPOCH FROM pg_catalog.now() - v.created_at) * 1000)::bigint::text AS age_ms
       FROM public.document_versions v
       JOIN public.documents d ON d.id = v.document_id AND d.user_id = v.user_id
      WHERE v.id = $1 AND v.user_id = $2
      FOR UPDATE OF v`,
    [versionId, tx.userId],
  );
  const row = rows[0];
  if (!row || !CLAIMABLE.includes(row.status)) return null;
  await tx.client.query(
    `UPDATE public.document_versions SET status = 'processing' WHERE id = $1 AND user_id = $2`,
    [versionId, tx.userId],
  );
  return {
    versionId: row.id,
    documentId: row.document_id,
    storageKey: row.storage_key,
    sizeBytes: Number(row.size_bytes),
    title: row.title,
    ageMs: Number(row.age_ms),
  };
}

/**
 * Progress heartbeat: refreshes `updated_at` (by the update trigger) of a version that is still
 * `processing`, so reconciliation does not take a long or rate-limited job for a lost one.
 * Returns false once the version has left `processing` (activated, cancelled, deleted).
 */
export async function touchVersion(tx: UserTx, versionId: string): Promise<boolean> {
  const { rowCount } = await tx.client.query(
    `UPDATE public.document_versions SET status = status
      WHERE id = $1 AND user_id = $2 AND status = 'processing'`,
    [versionId, tx.userId],
  );
  return rowCount === 1;
}

export type ResumeScheduled = 'scheduled' | 'already_queued' | 'not_processing';

/**
 * Rate-limit pause: queues the version's next ingest job to start after `startAfterSeconds` and
 * refreshes its `updated_at`, in this transaction, so the version is never left `processing`
 * with no job to finish it. The caller's job then completes instead of failing, keeping its
 * pg-boss retries for real failures.
 *
 * - `scheduled`: the successor job was queued (stately allows one queued job beside the
 *   caller's active one);
 * - `already_queued`: a queued job for the version exists already (reconciliation sent one);
 *   it will finish the version, and no second one is created;
 * - `not_processing`: the version was cancelled, deleted or finished meanwhile; nothing to do.
 * A failure to send throws and rolls back, so the caller's job fails and pg-boss retries it.
 */
export async function scheduleIngestResume(
  tx: UserTx,
  jobs: JobSender,
  versionId: string,
  startAfterSeconds: number,
): Promise<ResumeScheduled> {
  const { rows } = await tx.client.query<{ status: string }>(
    `SELECT status FROM public.document_versions
      WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [versionId, tx.userId],
  );
  if (rows[0]?.status !== 'processing') return 'not_processing';
  await touchVersion(tx, versionId);
  const id = await jobs.sendIngest(tx, { userId: tx.userId, versionId }, { startAfterSeconds });
  return id ? 'scheduled' : 'already_queued';
}

/**
 * Terminal failure (PLAN.md §10): `failed` with a code, storage key released and its file queued
 * for deletion, in this transaction. Only a queued/processing version is failed: a version that
 * was cancelled meanwhile already had its file queued for deletion, and a ready one is not
 * touched. `current_version_id` is never touched. Returns whether the version was failed.
 */
export async function failVersion(
  tx: UserTx,
  jobs: JobSender,
  versionId: string,
  code: IngestErrorCode,
  pageCount: number | null = null,
): Promise<boolean> {
  const { rows } = await tx.client.query<{ status: string; storage_key: string | null }>(
    `SELECT status, storage_key FROM public.document_versions
      WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [versionId, tx.userId],
  );
  const row = rows[0];
  if (!row || !CLAIMABLE.includes(row.status)) return false;
  await tx.client.query(
    `UPDATE public.document_versions
        SET status = 'failed', error_code = $3, storage_key = NULL,
            page_count = COALESCE($4, page_count)
      WHERE id = $1 AND user_id = $2`,
    [versionId, tx.userId, code, pageCount],
  );
  if (row.storage_key) await jobs.sendDeleteFile(tx, { storageKey: row.storage_key });
  return true;
}

export interface ActivationInput {
  versionId: string;
  documentId: string;
  pageCount: number;
  skippedPages: number[];
  chunks: readonly ChunkDraft[];
  vectors: readonly number[][];
  embeddingModel: string;
}

export type ActivationResult =
  | {
      activated: true;
      chunkCount: number;
      supersededVersionId: string | null;
      redacted: number;
      redactedQuestions: number;
    }
  | { activated: false; reason: 'document_gone' | 'version_not_processing' };

/** Rows per INSERT statement; keeps each statement's parameter payload moderate. */
const INSERT_BATCH = 200;

/**
 * Activation (PLAN.md §11), one transaction:
 * 1. lock the user's sources (exclusive: no exchange is saved meanwhile), the document, then the
 *    version; stop if the document is gone or the version is no longer `processing` (cancelled
 *    by a newer upload, deleted, or activated by a duplicate job);
 * 2. insert chunks and blocks (after clearing any rows for this version, so a version can never
 *    hold two copies); set the version `ready` with its page count and skipped pages;
 * 3. redact messages citing the old current version and delete their citations; redact
 *    questions (and conversation titles, missing items) quoting text the old version had and the
 *    new one no longer has (M6);
 * 4. delete the old version's chunks and blocks;
 * 5. mark the old version `superseded`, releasing its storage key;
 * 6. point `current_version_id` at the new version;
 * 7. queue deletion of the old file.
 * Searchability switches atomically at COMMIT: before it, only the old version is current; after
 * it, only the new one.
 */
export async function activateVersion(
  tx: UserTx,
  jobs: JobSender,
  input: ActivationInput,
): Promise<ActivationResult> {
  if (input.vectors.length !== input.chunks.length) throw new Error('one vector per chunk');
  const { client, userId } = tx;

  await lockUserSources(tx, 'exclusive');
  const doc = await client.query<{ current_version_id: string | null; title: string }>(
    `SELECT current_version_id, title FROM public.documents
      WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [input.documentId, userId],
  );
  const document = doc.rows[0];
  if (!document) return { activated: false, reason: 'document_gone' };

  const ver = await client.query<{ status: string }>(
    `SELECT status FROM public.document_versions
      WHERE id = $1 AND document_id = $2 AND user_id = $3 FOR UPDATE`,
    [input.versionId, input.documentId, userId],
  );
  if (ver.rows[0]?.status !== 'processing') {
    return { activated: false, reason: 'version_not_processing' };
  }

  // Never two copies: whatever an earlier attempt might have left is replaced.
  await client.query('DELETE FROM public.chunks WHERE version_id = $1 AND user_id = $2', [
    input.versionId,
    userId,
  ]);

  for (let start = 0; start < input.chunks.length; start += INSERT_BATCH) {
    const batch = input.chunks.slice(start, start + INSERT_BATCH);
    const rows = batch.map((c, i) => ({
      ordinal: c.ordinal,
      kind: c.kind,
      page_start: c.pageStart,
      page_end: c.pageEnd,
      section_path: c.sectionPath,
      content: c.content,
      embed_text: c.embedText,
      embedding: `[${(input.vectors[start + i] as number[]).join(',')}]`,
    }));
    const inserted = await client.query<{ id: string; ordinal: number }>(
      `INSERT INTO public.chunks
         (version_id, document_id, user_id, ordinal, kind, page_start, page_end, section_path,
          content, embed_text, embedding, embedding_model)
       SELECT $1, $2, $3, r.ordinal, r.kind, r.page_start, r.page_end,
              ARRAY(SELECT jsonb_array_elements_text(r.section_path)),
              r.content, r.embed_text, r.embedding::vector, $4
         FROM jsonb_to_recordset($5::jsonb) AS r(
           ordinal int, kind text, page_start int, page_end int, section_path jsonb,
           content text, embed_text text, embedding text)
       RETURNING id, ordinal`,
      [input.versionId, input.documentId, userId, input.embeddingModel, JSON.stringify(rows)],
    );
    const idByOrdinal = new Map(inserted.rows.map((r) => [r.ordinal, r.id]));
    const blocks = batch.flatMap((c) =>
      c.blocks.map((b, blockIndex) => ({
        chunk_id: idByOrdinal.get(c.ordinal),
        block_index: blockIndex,
        page: b.page,
        text: b.text,
      })),
    );
    await client.query(
      `INSERT INTO public.chunk_blocks (chunk_id, user_id, block_index, page, text)
       SELECT r.chunk_id, $1, r.block_index, r.page, r.text
         FROM jsonb_to_recordset($2::jsonb) AS r(chunk_id uuid, block_index int, page int, text text)`,
      [userId, JSON.stringify(blocks)],
    );
  }

  await client.query(
    `UPDATE public.document_versions
        SET status = 'ready', page_count = $3, skipped_pages = $4::int[], error_code = NULL
      WHERE id = $1 AND user_id = $2`,
    [input.versionId, userId, input.pageCount, input.skippedPages],
  );

  const oldId = document.current_version_id;
  let redacted = 0;
  let redactedQuestions = 0;
  let oldKey: string | null = null;
  if (oldId && oldId !== input.versionId) {
    redacted = await redactMessagesCitingVersions(tx, [oldId], 'source_replaced', document.title);
    const quotes = await redactQuotes(
      tx,
      [oldId],
      'source_replaced',
      input.chunks.map((c) => c.content),
    );
    redactedQuestions = quotes.questions;
    await client.query('DELETE FROM public.chunks WHERE version_id = $1 AND user_id = $2', [
      oldId,
      userId,
    ]);
    const old = await client.query<{ storage_key: string | null }>(
      `WITH prev AS (
         SELECT id, storage_key FROM public.document_versions
          WHERE id = $1 AND user_id = $2 FOR UPDATE
       )
       UPDATE public.document_versions v
          SET status = 'superseded', storage_key = NULL
         FROM prev WHERE v.id = prev.id
       RETURNING prev.storage_key`,
      [oldId, userId],
    );
    oldKey = old.rows[0]?.storage_key ?? null;
  }

  await client.query(
    'UPDATE public.documents SET current_version_id = $1 WHERE id = $2 AND user_id = $3',
    [input.versionId, input.documentId, userId],
  );
  if (oldKey) await jobs.sendDeleteFile(tx, { storageKey: oldKey });

  return {
    activated: true,
    chunkCount: input.chunks.length,
    supersededVersionId: oldId && oldId !== input.versionId ? oldId : null,
    redacted,
    redactedQuestions,
  };
}
