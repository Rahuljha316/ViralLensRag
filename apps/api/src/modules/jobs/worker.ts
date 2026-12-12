import type { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { EmbeddingProvider } from '../../providers/embedding/types.js';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';
import { handleIngest, handleIngestDead, type IngestLimits } from '../ingestion/ingest.js';
import { JobSender } from './boss.js';
import { handleDeleteFile, handleDeleteFileDead, runOrphanSweep } from './handlers.js';
import { ORPHAN_SWEEP_CRON, QUEUE } from './queues.js';

export interface WorkerDeps {
  boss: PgBoss;
  pool: Pool;
  storage: StorageAdapter;
  logger: Logger;
  orphanGraceMs: number;
  embedder: EmbeddingProvider;
  ingestLimits: IngestLimits;
}

/** Registers every job handler and the orphan-sweep schedule. */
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
  };

  // One job per fetch; job.signal aborts extraction and embedding when the claim is lost.
  // A thrown error fails the job, so pg-boss retries it and finally dead-letters it.
  await boss.work(QUEUE.ingest, async (batch) => {
    for (const job of batch) await handleIngest(ingestDeps, job);
  });

  await boss.work(QUEUE.ingestDead, async (batch) => {
    for (const job of batch) await handleIngestDead(ingestDeps, job.data);
  });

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
