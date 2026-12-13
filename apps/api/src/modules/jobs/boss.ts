import { sql } from 'drizzle-orm';
import { PgBoss, fromDrizzle, type ConstructorOptions, type Db } from 'pg-boss';
import type { Logger } from 'pino';
import type { UserTx } from '../../db/withUser.js';
import { safeError } from '../../logging/safeError.js';
import { PGBOSS_SCHEMA } from '../../db/migrate.js';
import { QUEUE, QUEUE_DEFINITIONS, type DeleteFilePayload, type IngestPayload } from './queues.js';

export type BossRole = 'api' | 'worker';

/**
 * The pg-boss configuration used in production (and by the tests that verify it). pg-boss
 * connects as app_runtime, which has DML on the pgboss schema and nothing else, so every option
 * that would make pg-boss issue DDL at runtime is off:
 *
 * - `migrate`, `createSchema`: the schema is installed by migrations as app_owner (0006).
 * - `reindex`: maintenance would otherwise run REINDEX INDEX CONCURRENTLY on bloated job indexes.
 * - `persistQueueStats`: creates queue_stats partitions.
 * - queues are never `partition: true` (see queues.ts).
 *
 * The API only sends jobs: no supervision, no cron. The worker supervises (maintenance) and
 * runs the cron scheduler.
 */
export function bossOptions(connectionString: string, role: BossRole): ConstructorOptions {
  return {
    connectionString,
    schema: PGBOSS_SCHEMA,
    application_name: role === 'api' ? 'rag-api-boss' : 'rag-worker-boss',
    max: role === 'api' ? 3 : 5,
    migrate: false,
    createSchema: false,
    reindex: false,
    persistQueueStats: false,
    supervise: role === 'worker',
    schedule: role === 'worker',
  };
}

export function createBoss(connectionString: string, role: BossRole, logger?: Logger): PgBoss {
  const boss = new PgBoss(bossOptions(connectionString, role));
  boss.on('error', (err: unknown) => logger?.error({ err: safeError(err) }, 'pg-boss error'));
  return boss;
}

/**
 * Creates every queue (idempotent) and brings existing queues' options in line with the
 * definitions. A send to a queue that does not exist fails, so the API and the worker both run
 * this at startup.
 *
 * The ingest job expiry depends on the worker's settings (page limit, extraction time, embedding
 * rate limits: ingestExpireInSeconds). The worker passes it and it is applied; the API, which
 * does not read those settings, passes nothing and leaves an existing queue's expiry as the
 * worker set it (a queue the API creates first gets the default-settings value).
 */
export async function ensureQueues(
  boss: PgBoss,
  opts: { ingestExpireInSeconds?: number } = {},
): Promise<void> {
  for (const definition of QUEUE_DEFINITIONS) {
    const { name } = definition;
    const options = { ...definition.options };
    if (name === QUEUE.ingest && opts.ingestExpireInSeconds !== undefined) {
      options.expireInSeconds = opts.ingestExpireInSeconds;
    }
    const existing = await boss.getQueue(name);
    if (!existing) {
      await boss.createQueue(name, options);
      continue;
    }
    if (existing.policy !== options.policy) {
      throw new Error(
        `queue ${name} has policy ${String(existing.policy)}, expected ${options.policy ?? 'standard'}`,
      );
    }
    // Policy cannot change after creation (checked above); everything else is re-applied.
    const updatable = { ...options };
    delete updatable.policy;
    if (name === QUEUE.ingest && opts.ingestExpireInSeconds === undefined) {
      delete updatable.expireInSeconds;
    }
    await boss.updateQueue(name, updatable);
  }
}

/** pg-boss database adapter bound to a withUser transaction's own connection. */
export function bossDb(tx: UserTx): Db {
  return fromDrizzle(tx.db, sql);
}

/**
 * Sends jobs inside the caller's `withUser` transaction (D6): pg-boss's insert runs on the
 * transaction's own connection through the Drizzle adapter, so the job exists exactly when the
 * transaction commits. Payloads are ids and storage keys only.
 */
export class JobSender {
  constructor(private readonly boss: PgBoss) {}

  /**
   * Enqueues ingestion of a version. Returns null if a job for it is already queued.
   *
   * The queue is stately with the version id as singleton key: at most one queued and one active
   * job per version. So a job may queue its own successor while it is still active (a rate-limit
   * pause), but no second queued job can exist. `startAfterSeconds` delays the job.
   */
  async sendIngest(
    tx: UserTx,
    payload: IngestPayload,
    opts: { startAfterSeconds?: number } = {},
  ): Promise<string | null> {
    if (payload.userId !== tx.userId) throw new Error('ingest payload user does not match context');
    return this.boss.send(QUEUE.ingest, payload, {
      db: bossDb(tx),
      singletonKey: payload.versionId,
      ...(opts.startAfterSeconds !== undefined ? { startAfter: opts.startAfterSeconds } : {}),
    });
  }

  async sendDeleteFile(tx: UserTx, payload: DeleteFilePayload): Promise<string | null> {
    return this.boss.send(QUEUE.deleteFile, payload, { db: bossDb(tx) });
  }
}
