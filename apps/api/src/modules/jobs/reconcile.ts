import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { withUser, type UserTx } from '../../db/withUser.js';
import { redactMessagesCitingVersions } from '../documents/redaction.js';
import { lockUserSources } from '../documents/repository.js';
import { failVersion } from '../ingestion/repository.js';
import type { JobSender } from './boss.js';

/**
 * reconcile (PLAN.md §7, M6), every 10 minutes: the safety net behind transactional enqueueing.
 *
 * 1. Stuck versions. `maint_stale_versions` lists versions left queued/processing past the stale
 *    threshold (a lost job, a crash between claim and completion). Each is re-checked under its
 *    owner's RLS and then either re-sent to `ingest` (the stately singleton makes duplicates
 *    harmless; the version's `updated_at` is touched so it is not re-sent every run) or, once it
 *    is older than the give-up limit, failed with `processing_failed` and its file queued for
 *    deletion, so nothing stays "processing" forever.
 *
 * 2. Unsearchable leftovers. `maint_unsearchable_chunk_versions` lists versions that still hold
 *    chunks although they are not their document's current version. Activation and deletion
 *    never leave such rows; if a bug ever did, they are removed here: answers citing them are
 *    redacted (`source_replaced`), the chunks (with embeddings and full-text entries) and blocks
 *    deleted, and a `ready` version that is not current is superseded and its file released.
 *
 * The maintenance functions return ids only and see no content; every change is made inside the
 * owner's `withUser` transaction, under the same locks as activation and deletion.
 */

export interface ReconcileDeps {
  pool: Pool;
  jobs: JobSender;
  logger: Logger;
  /** Queued/processing versions untouched for longer than this are re-sent. */
  staleAfterMs: number;
  /** Versions created longer ago than this are failed instead of re-sent. */
  giveUpAfterMs: number;
  /** Leftover chunk sets handled per run. */
  batchSize?: number;
}

export interface ReconcileResult {
  requeued: number;
  failed: number;
  unsearchableCleaned: number;
  redacted: number;
}

const interval = (ms: number): string => `${Math.max(0, Math.floor(ms / 1000))} seconds`;

type StaleAction = 'requeued' | 'failed' | 'skipped';

async function reconcileStale(
  tx: UserTx,
  jobs: JobSender,
  versionId: string,
  deps: Pick<ReconcileDeps, 'staleAfterMs' | 'giveUpAfterMs'>,
): Promise<StaleAction> {
  // Re-check under RLS and a row lock: the version may have moved on since the listing.
  const { rows } = await tx.client.query<{ stale: boolean; expired: boolean }>(
    `SELECT updated_at < pg_catalog.now() - $3::interval AS stale,
            created_at < pg_catalog.now() - $4::interval AS expired
       FROM public.document_versions
      WHERE id = $1 AND user_id = $2 AND status IN ('queued', 'processing')
      FOR UPDATE`,
    [versionId, tx.userId, interval(deps.staleAfterMs), interval(deps.giveUpAfterMs)],
  );
  const row = rows[0];
  if (!row?.stale) return 'skipped';
  if (row.expired) {
    return (await failVersion(tx, jobs, versionId, 'processing_failed')) ? 'failed' : 'skipped';
  }
  // The update trigger refreshes updated_at.
  await tx.client.query(
    'UPDATE public.document_versions SET status = status WHERE id = $1 AND user_id = $2',
    [versionId, tx.userId],
  );
  await jobs.sendIngest(tx, { userId: tx.userId, versionId });
  return 'requeued';
}

async function cleanUnsearchable(
  tx: UserTx,
  jobs: JobSender,
  versionId: string,
): Promise<{ cleaned: boolean; redacted: number }> {
  const { client, userId } = tx;
  await lockUserSources(tx, 'exclusive');
  const doc = await client.query<{
    document_id: string;
    current_version_id: string | null;
    title: string;
  }>(
    `SELECT d.id AS document_id, d.current_version_id, d.title
       FROM public.document_versions v
       JOIN public.documents d ON d.id = v.document_id AND d.user_id = v.user_id
      WHERE v.id = $1 AND v.user_id = $2
        FOR UPDATE OF d`,
    [versionId, userId],
  );
  const d = doc.rows[0];
  // Gone, or it became current meanwhile: nothing to clean.
  if (!d || d.current_version_id === versionId) return { cleaned: false, redacted: 0 };

  const redacted = await redactMessagesCitingVersions(tx, [versionId], 'source_replaced', d.title);
  await client.query('DELETE FROM public.chunks WHERE version_id = $1 AND user_id = $2', [
    versionId,
    userId,
  ]);
  const released = await client.query<{ storage_key: string | null }>(
    `WITH v AS (
       SELECT id, storage_key FROM public.document_versions
        WHERE id = $1 AND user_id = $2 AND status = 'ready' FOR UPDATE
     )
     UPDATE public.document_versions dv SET status = 'superseded', storage_key = NULL
       FROM v WHERE dv.id = v.id
     RETURNING v.storage_key`,
    [versionId, userId],
  );
  const key = released.rows[0]?.storage_key;
  if (key) await jobs.sendDeleteFile(tx, { storageKey: key });
  return { cleaned: true, redacted };
}

export async function runReconcile(deps: ReconcileDeps): Promise<ReconcileResult> {
  const result: ReconcileResult = { requeued: 0, failed: 0, unsearchableCleaned: 0, redacted: 0 };

  const stale = await deps.pool.query<{ user_id: string; version_id: string }>(
    'SELECT user_id, version_id FROM public.maint_stale_versions($1::interval)',
    [interval(deps.staleAfterMs)],
  );
  for (const r of stale.rows) {
    const action = await withUser(deps.pool, r.user_id, (tx) =>
      reconcileStale(tx, deps.jobs, r.version_id, deps),
    );
    if (action === 'requeued') result.requeued++;
    else if (action === 'failed') result.failed++;
  }

  const leftovers = await deps.pool.query<{ user_id: string; version_id: string }>(
    'SELECT user_id, version_id FROM public.maint_unsearchable_chunk_versions($1)',
    [deps.batchSize ?? 100],
  );
  for (const r of leftovers.rows) {
    const out = await withUser(deps.pool, r.user_id, (tx) =>
      cleanUnsearchable(tx, deps.jobs, r.version_id),
    );
    if (out.cleaned) result.unsearchableCleaned++;
    result.redacted += out.redacted;
  }

  if (result.requeued || result.failed || result.unsearchableCleaned) {
    deps.logger.warn(result, 'reconcile repaired state');
  }
  return result;
}
