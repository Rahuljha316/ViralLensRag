import type { UserTx } from '../../db/withUser.js';
import type { JobSender } from '../jobs/boss.js';
import { redactMessagesCitingVersions, redactQuotes } from './redaction.js';
import { lockUserSources } from './repository.js';

export interface DeletionResult {
  /** Assistant answers that cited the document and were redacted. */
  redactedAnswers: number;
  /** User questions that quoted the document and were redacted. */
  redactedQuestions: number;
  /** Files queued for deletion. */
  filesQueued: number;
}

/**
 * Deletes a document completely (PLAN.md §11), in the caller's ONE withUser transaction:
 *
 * 1. lock the user's sources (exclusive), then the document row; null when it does not exist
 *    or is not the user's (RLS hides it);
 * 2. lock all its versions and collect their storage keys;
 * 3. redact answers citing any version (`source_deleted`), deleting their citations;
 * 4. redact questions, conversation titles and missing items that quote its content (read from
 *    its chunks before they go);
 * 5. delete the document: versions, chunks (with embeddings and full-text entries) and blocks
 *    go with it by cascade;
 * 6. queue `delete-file` for every storage key still held (queued, processing, ready versions).
 *
 * Everything commits together or not at all: a failure at any step leaves the document, its
 * files and every message exactly as they were. Pending ingest jobs for its versions find
 * nothing at their next claim, and an ingest already running cannot activate (its activation
 * locks the document row and finds it gone).
 */
export async function deleteDocument(
  tx: UserTx,
  jobs: JobSender,
  documentId: string,
): Promise<DeletionResult | null> {
  const { client, userId } = tx;
  await lockUserSources(tx, 'exclusive');
  const doc = await client.query<{ id: string }>(
    'SELECT id FROM public.documents WHERE id = $1 AND user_id = $2 FOR UPDATE',
    [documentId, userId],
  );
  if (doc.rowCount === 0) return null;

  const versions = await client.query<{ id: string; storage_key: string | null }>(
    `SELECT id, storage_key FROM public.document_versions
      WHERE document_id = $1 AND user_id = $2
      ORDER BY version_no
      FOR UPDATE`,
    [documentId, userId],
  );
  const versionIds = versions.rows.map((v) => v.id);
  const keys = versions.rows.flatMap((v) => (v.storage_key ? [v.storage_key] : []));

  const redactedAnswers = await redactMessagesCitingVersions(tx, versionIds, 'source_deleted', '');
  const quotes = await redactQuotes(tx, versionIds, 'source_deleted');

  await client.query('DELETE FROM public.documents WHERE id = $1 AND user_id = $2', [
    documentId,
    userId,
  ]);
  for (const storageKey of keys) await jobs.sendDeleteFile(tx, { storageKey });

  return { redactedAnswers, redactedQuestions: quotes.questions, filesQueued: keys.length };
}
