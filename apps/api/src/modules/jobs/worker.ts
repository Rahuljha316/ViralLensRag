import type { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { EmbeddingProvider } from '../../providers/embedding/types.js';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';
import { handleIngest, handleIngestDead, type IngestLimits } from '../ingestion/ingest.js';
import { JobSender } from './boss.js';
import { persistSafely } from './failures.js';
import { handleDeleteFile, handleDeleteFileDead, runOrphanSweep } from './handlers.js';
import { ORPHAN_SWEEP_CRON, QUEUE, RECONCILE_CRON } from './queues.js';
import { runReconcile } from './reconcile.js';

export interface WorkerDeps {
  boss: PgBoss;
  pool: Pool;
  storage: StorageAdapter;
  logger: Logger;
  orphanGraceMs: number;
  embedder: EmbeddingProvider;
  ingestLimits: IngestLimits;
  /** Reconciliation thresholds (M6). */
  reconcile: { staleAfterMs: number; giveUpAfterMs: number };
}

/** Registers every job handler and the orphan-sweep and reconcile schedules. */
export async function registerWorkers(deps: WorkerDeps): Promise<void> {
  const { boss, storage, logger } = deps;
  const jobs = new JobSender(boss);
  const ingestDeps = {
    pool: deps.pool,
    storage,
    jobs,
    embedder: deps.embedder,
    logger,
    limits: deps.ingestLimits,
    // A version still rate limited past this age is failed, not paused again.
    giveUpAfterMs: deps.reconcile.giveUpAfterMs,
  };

  // One job per fetch; job.signal aborts extraction and embedding when the claim is lost.
  // A thrown error fails the job, so pg-boss retries it and finally dead-letters it.
  //
  // Every handler is wrapped in persistSafely: pg-boss stores a thrown error (message, stack,
  // causes, properties) in pgboss.job, so it is replaced by a JobFailure carrying a safe summary.
  await boss.work(
    QUEUE.ingest,
    persistSafely(async (batch) => {
      for (const job of batch) await handleIngest(ingestDeps, job);
    }),
  );

  await boss.work(
    QUEUE.ingestDead,
    persistSafely(async (batch) => {
      for (const job of batch) await handleIngestDead(ingestDeps, job.data);
    }),
  );

  await boss.work(
    QUEUE.deleteFile,
    persistSafely(async (jobs) => {
      for (const job of jobs) await handleDeleteFile({ storage, logger }, job.data);
    }),
  );

  await boss.work(
    QUEUE.deleteFileDead,
    persistSafely((jobs) => {
      for (const job of jobs) handleDeleteFileDead({ logger }, job.data);
      return Promise.resolve();
    }),
  );

  await boss.work(
    QUEUE.orphanSweep,
    persistSafely(async () => {
      await runOrphanSweep({
        storage,
        pool: deps.pool,
        logger,
        graceMs: deps.orphanGraceMs,
      });
    }),
  );

  await boss.work(
    QUEUE.reconcile,
    persistSafely(async () => {
      await runReconcile({ pool: deps.pool, jobs, logger, ...deps.reconcile });
    }),
  );

  await boss.schedule(QUEUE.orphanSweep, ORPHAN_SWEEP_CRON);
  await boss.schedule(QUEUE.reconcile, RECONCILE_CRON);
}
