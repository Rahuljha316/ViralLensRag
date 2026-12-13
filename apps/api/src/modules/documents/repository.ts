import type { DocumentSummary, DocumentVersion, StorageUsage, VersionStatus } from '@app/shared';
import type { UserTx } from '../../db/withUser.js';

/**
 * Document and version queries. Every function takes a `UserTx`, so every statement runs under
 * RLS as the transaction's user. Queries also filter on `user_id` explicitly: RLS is the
 * guarantee, the filter documents intent and lets the planner use the per-user indexes.
 */

/** Advisory-lock namespace for per-user upload serialisation (two-int4 key space). */
const UPLOAD_LOCK_NAMESPACE = 72_001;

/** Statuses that count towards the logical storage quota (PLAN.md §9, D15). */
export const QUOTA_STATUSES: readonly VersionStatus[] = ['queued', 'processing', 'ready'];
/** Statuses of versions that a newer upload cancels. */
export const PENDING_STATUSES: readonly VersionStatus[] = ['queued', 'processing'];

/**
 * Serialises quota-checked uploads of one user until the transaction ends, so two concurrent
 * uploads cannot both pass the same quota check.
 */
export async function lockUserUploads(tx: UserTx): Promise<void> {
  await tx.client.query(
    'SELECT pg_catalog.pg_advisory_xact_lock($1::int4, pg_catalog.hashtext($2))',
    [UPLOAD_LOCK_NAMESPACE, tx.userId],
  );
}

/** Advisory-lock namespace for a user's searchable sources (M6). */
const SOURCES_LOCK_NAMESPACE = 72_002;

/**
 * Per-user lock between changes to what is searchable and the saving of answers (M6):
 * activation, deletion and reconciliation take it `exclusive`; saving an exchange takes it
 * `shared` (saves do not block one another). It does two things:
 *
 * - no deadlock: a save locks its conversation row and then the documents it used; a deletion or
 *   activation locks a document and then updates messages and conversation titles. Without a
 *   common first lock, each could hold what the other waits for.
 * - no missed question: while a deletion or activation scans the user's questions for quotes of
 *   removed content, no exchange is saved, so none commits between the scan and the commit.
 *
 * It is always taken before any conversation or document row lock in the same transaction.
 */
export async function lockUserSources(tx: UserTx, mode: 'shared' | 'exclusive'): Promise<void> {
  const fn = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await tx.client.query(`SELECT pg_catalog.${fn}($1::int4, pg_catalog.hashtext($2))`, [
    SOURCES_LOCK_NAMESPACE,
    tx.userId,
  ]);
}

export async function documentExists(tx: UserTx, documentId: string): Promise<boolean> {
  const { rows } = await tx.client.query(
    'SELECT 1 FROM public.documents WHERE id = $1 AND user_id = $2',
    [documentId, tx.userId],
  );
  return rows.length > 0;
}

/** Locks the document row for this transaction. Null if it does not exist or is not the user's. */
export async function lockDocument(tx: UserTx, documentId: string): Promise<{ id: string } | null> {
  const { rows } = await tx.client.query<{ id: string }>(
    'SELECT id FROM public.documents WHERE id = $1 AND user_id = $2 FOR UPDATE',
    [documentId, tx.userId],
  );
  return rows[0] ?? null;
}

export async function getUsage(
  tx: UserTx,
): Promise<{ documentCount: number; storageBytes: number }> {
  const { rows } = await tx.client.query<{ document_count: string; storage_bytes: string }>(
    `SELECT
       (SELECT count(*) FROM public.documents WHERE user_id = $1) AS document_count,
       (SELECT COALESCE(sum(size_bytes), 0) FROM public.document_versions
         WHERE user_id = $1 AND status = ANY ($2::text[])) AS storage_bytes`,
    [tx.userId, QUOTA_STATUSES],
  );
  const row = rows[0];
  return {
    documentCount: Number(row?.document_count ?? 0),
    storageBytes: Number(row?.storage_bytes ?? 0),
  };
}

export async function insertDocument(tx: UserTx, title: string): Promise<string> {
  const { rows } = await tx.client.query<{ id: string }>(
    'INSERT INTO public.documents (user_id, title) VALUES ($1, $2) RETURNING id',
    [tx.userId, title],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('document insert returned no id');
  return id;
}

/**
 * Cancels the document's queued and processing versions and releases their storage keys
 * (a newer upload supersedes them; PLAN.md §8 step 4). Returns the released keys, whose files the
 * caller queues for deletion in the same transaction.
 */
export async function cancelPendingVersions(tx: UserTx, documentId: string): Promise<string[]> {
  const { rows } = await tx.client.query<{ storage_key: string | null }>(
    `WITH pending AS (
       SELECT id, storage_key FROM public.document_versions
       WHERE document_id = $1 AND user_id = $2 AND status = ANY ($3::text[])
       FOR UPDATE
     )
     UPDATE public.document_versions v
        SET status = 'cancelled', storage_key = NULL
       FROM pending
      WHERE v.id = pending.id
     RETURNING pending.storage_key`,
    [documentId, tx.userId, PENDING_STATUSES],
  );
  return rows.flatMap((r) => (r.storage_key ? [r.storage_key] : []));
}

export async function insertVersion(
  tx: UserTx,
  v: { documentId: string; storageKey: string; filename: string; sizeBytes: number },
): Promise<string> {
  // The document row is locked by the caller, so version numbers cannot race.
  const { rows } = await tx.client.query<{ id: string }>(
    `INSERT INTO public.document_versions
       (document_id, user_id, version_no, storage_key, filename, size_bytes, status)
     SELECT $1, $2, COALESCE(max(version_no), 0) + 1, $3, $4, $5, 'queued'
       FROM public.document_versions WHERE document_id = $1 AND user_id = $2
     RETURNING id`,
    [v.documentId, tx.userId, v.storageKey, v.filename, v.sizeBytes],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('version insert returned no id');
  return id;
}

interface VersionRow {
  id: string;
  version_no: number;
  filename: string;
  size_bytes: string;
  page_count: number | null;
  status: VersionStatus;
  error_code: string | null;
  skipped_pages: number[];
  created_at: Date;
  updated_at: Date;
}

interface DocumentRow {
  id: string;
  title: string;
  created_at: Date;
  current: VersionRow | null;
  latest: VersionRow | null;
}

function toVersion(r: VersionRow | null): DocumentVersion | null {
  if (!r) return null;
  return {
    id: r.id,
    versionNo: r.version_no,
    filename: r.filename,
    sizeBytes: Number(r.size_bytes),
    pageCount: r.page_count,
    status: r.status,
    errorCode: r.error_code,
    skippedPages: r.skipped_pages,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function toSummary(r: DocumentRow): DocumentSummary {
  return {
    id: r.id,
    title: r.title,
    createdAt: new Date(r.created_at).toISOString(),
    currentVersion: toVersion(r.current),
    latestVersion: toVersion(r.latest),
  };
}

// Selected version columns. storage_key and user_id are deliberately not exposed.
const VERSION_JSON = (alias: string) => `json_build_object(
  'id', ${alias}.id, 'version_no', ${alias}.version_no, 'filename', ${alias}.filename,
  'size_bytes', ${alias}.size_bytes::text, 'page_count', ${alias}.page_count,
  'status', ${alias}.status, 'error_code', ${alias}.error_code,
  'skipped_pages', ${alias}.skipped_pages, 'created_at', ${alias}.created_at,
  'updated_at', ${alias}.updated_at)`;

const DOCUMENT_SELECT = `
  SELECT d.id, d.title, d.created_at,
         (SELECT ${VERSION_JSON('c')} FROM public.document_versions c
           WHERE c.id = d.current_version_id) AS current,
         (SELECT ${VERSION_JSON('l')} FROM public.document_versions l
           WHERE l.document_id = d.id ORDER BY l.version_no DESC LIMIT 1) AS latest
    FROM public.documents d
   WHERE d.user_id = $1`;

export async function listDocuments(tx: UserTx): Promise<DocumentSummary[]> {
  const { rows } = await tx.client.query<DocumentRow>(
    `${DOCUMENT_SELECT} ORDER BY d.created_at DESC, d.id`,
    [tx.userId],
  );
  return rows.map(toSummary);
}

export async function getDocument(tx: UserTx, documentId: string): Promise<DocumentSummary | null> {
  const { rows } = await tx.client.query<DocumentRow>(`${DOCUMENT_SELECT} AND d.id = $2`, [
    tx.userId,
    documentId,
  ]);
  return rows[0] ? toSummary(rows[0]) : null;
}

export async function getVersion(tx: UserTx, versionId: string): Promise<DocumentVersion | null> {
  const { rows } = await tx.client.query<{ v: VersionRow }>(
    `SELECT ${VERSION_JSON('v')} AS v FROM public.document_versions v
      WHERE v.id = $1 AND v.user_id = $2`,
    [versionId, tx.userId],
  );
  return toVersion(rows[0]?.v ?? null);
}

export function usageDto(
  usage: { documentCount: number; storageBytes: number },
  limits: { maxDocumentsPerUser: number; maxStorageBytesPerUser: number },
): StorageUsage {
  return {
    documentCount: usage.documentCount,
    maxDocuments: limits.maxDocumentsPerUser,
    storageBytes: usage.storageBytes,
    maxStorageBytes: limits.maxStorageBytesPerUser,
  };
}
