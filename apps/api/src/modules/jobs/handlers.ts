import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';
import { deleteFilePayloadSchema } from './queues.js';

/**
 * delete-file (PLAN.md §8): the payload is a storage key only. The handler is given no database
 * access at all, so it cannot read or write user-owned records. Deleting a missing file succeeds,
 * so retries and duplicate jobs are harmless.
 *
 * A malformed payload is logged and dropped: it can never succeed, so retrying it is pointless,
 * and its value is untrusted and is not logged.
 */
export async function handleDeleteFile(
  deps: { storage: StorageAdapter; logger: Logger },
  data: unknown,
): Promise<void> {
  const parsed = deleteFilePayloadSchema.safeParse(data);
  if (!parsed.success) {
    deps.logger.error('delete-file: malformed payload dropped');
    return;
  }
  await deps.storage.delete(parsed.data.storageKey);
}

/** delete-file-dead: deletion failed on every retry. Logged; the orphan sweeper is the backstop. */
export function handleDeleteFileDead(deps: { logger: Logger }, data: unknown): void {
  const parsed = deleteFilePayloadSchema.safeParse(data);
  deps.logger.error(
    { storageKey: parsed.success ? parsed.data.storageKey : '(malformed)' },
    'delete-file exhausted its retries; the orphan sweeper will remove the file',
  );
}

export interface OrphanSweepDeps {
  storage: StorageAdapter;
  /** app_runtime pool. Used only for maint_referenced_storage_keys, without user context. */
  pool: Pool;
  logger: Logger;
  /** Files younger than this are never touched. */
  graceMs: number;
  now?: () => number;
  batchSize?: number;
}

export interface OrphanSweepResult {
  stagingRemoved: number;
  objectsChecked: number;
  objectsRemoved: number;
}

/**
 * orphan-sweep (PLAN.md §8), hourly:
 * - staging: removes `.part` files older than the grace period (aborted or crashed uploads);
 * - objects: for files older than the grace period, asks `maint_referenced_storage_keys` which
 *   keys any version still references, and deletes the rest. This catches files left by a crash
 *   between promotion and commit, and files whose delete-file job was dead-lettered.
 *
 * The grace period must exceed any upload transaction: an upload promotes its file before its
 * transaction commits, so a younger unreferenced file may be about to become referenced.
 */
export async function runOrphanSweep(deps: OrphanSweepDeps): Promise<OrphanSweepResult> {
  const now = (deps.now ?? Date.now)();
  const cutoff = now - deps.graceMs;
  const batchSize = deps.batchSize ?? 500;
  const result: OrphanSweepResult = { stagingRemoved: 0, objectsChecked: 0, objectsRemoved: 0 };

  for await (const staged of deps.storage.listStaging(cutoff)) {
    await deps.storage.removeStaged(staged.path);
    result.stagingRemoved++;
  }

  let batch: string[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const { rows } = await deps.pool.query<{ key: string }>(
      'SELECT k AS key FROM public.maint_referenced_storage_keys($1::text[]) AS k',
      [batch],
    );
    const referenced = new Set(rows.map((r) => r.key));
    for (const key of batch) {
      if (referenced.has(key)) continue;
      await deps.storage.delete(key);
      result.objectsRemoved++;
    }
    result.objectsChecked += batch.length;
    batch = [];
  };

  for await (const object of deps.storage.listObjects(cutoff)) {
    batch.push(object.key);
    if (batch.length >= batchSize) await flush();
  }
  await flush();

  if (result.stagingRemoved || result.objectsRemoved) {
    deps.logger.info(result, 'orphan sweep removed files');
  }
  return result;
}
