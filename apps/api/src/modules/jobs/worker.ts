import type { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';
import { handleDeleteFile, handleDeleteFileDead, runOrphanSweep } from './handlers.js';
import { ORPHAN_SWEEP_CRON, QUEUE } from './queues.js';

export interface WorkerDeps {
  boss: PgBoss;
  pool: Pool;
  storage: StorageAdapter;
  logger: Logger;
  orphanGraceMs: number;
}

/**
 * Registers the M2 job handlers and the orphan-sweep schedule. `ingest` / `ingest-dead` handlers
 * arrive with ingestion (M3); until then those jobs wait in their queue.
 */
export async function registerWorkers(deps: WorkerDeps): Promise<void> {
  const { boss, storage, logger } = deps;

  await boss.work(QUEUE.deleteFile, async (jobs) => {
    for (const job of jobs) await handleDeleteFile({ storage, logger }, job.data);
  });

  await boss.work(QUEUE.deleteFileDead, (jobs) => {
    for (const job of jobs) handleDeleteFileDead({ logger }, job.data);
    return Promise.resolve();
  });

  await boss.work(QUEUE.orphanSweep, async () => {
    await runOrphanSweep({
      storage,
      pool: deps.pool,
      logger,
      graceMs: deps.orphanGraceMs,
    });
  });

  await boss.schedule(QUEUE.orphanSweep, ORPHAN_SWEEP_CRON);
}
