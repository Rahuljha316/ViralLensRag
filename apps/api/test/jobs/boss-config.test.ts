// M2 / V5: the production pg-boss configuration runs as app_runtime without any DDL.
import { randomUUID } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { JobSender, bossOptions, ensureQueues } from '../../src/modules/jobs/boss.js';
import {
  DEFAULT_INGEST_EXPIRE_SECONDS,
  ORPHAN_SWEEP_CRON,
  QUEUE,
  QUEUE_DEFINITIONS,
  ingestExpireInSeconds,
} from '../../src/modules/jobs/queues.js';
import { createUser, runtimePool, testEnv } from '../helpers/db.js';
import { startBoss } from '../helpers/documents.js';

const pool = runtimePool(1);
let worker: PgBoss;
let errors: unknown[];

beforeAll(async () => {
  ({ boss: worker, errors } = await startBoss('worker'));
});
afterAll(async () => {
  await worker.stop({ graceful: false });
  await pool.end();
});

describe('production pg-boss options', () => {
  it.each(['api', 'worker'] as const)(
    '%s: no runtime DDL (migrate, createSchema, reindex, queue stats off)',
    (role) => {
      const o = bossOptions('postgres://x', role);
      expect(o).toMatchObject({
        schema: 'pgboss',
        migrate: false,
        createSchema: false,
        reindex: false,
        persistQueueStats: false,
      });
      expect(o.supervise).toBe(role === 'worker');
      expect(o.schedule).toBe(role === 'worker');
    },
  );

  it('the connection is app_runtime', async () => {
    const { rows } = await pool.query<{ u: string }>('SELECT current_user AS u');
    expect(rows[0]?.u).toBe('app_runtime');
    expect(testEnv.TEST_DATABASE_URL_RUNTIME).toContain('app_runtime');
  });

  it('creates every queue with its options; no queue is partitioned', async () => {
    for (const def of QUEUE_DEFINITIONS) {
      const q = await worker.getQueue(def.name);
      expect(q, def.name).not.toBeNull();
      expect(q).toMatchObject({ name: def.name, ...def.options, partition: false });
    }
  });

  it('ensureQueues is idempotent and re-applies changed options', async () => {
    await worker.updateQueue(QUEUE.deleteFile, { retryLimit: 1 });
    await ensureQueues(worker);
    await ensureQueues(worker);
    expect(await worker.getQueue(QUEUE.deleteFile)).toMatchObject({ retryLimit: 10 });
  });

  it('a partitioned queue is impossible for app_runtime (it would need CREATE TABLE)', async () => {
    await expect(worker.createQueue('m2-partitioned-probe', { partition: true })).rejects.toThrow(
      /permission denied/,
    );
    expect(await worker.getQueue('m2-partitioned-probe')).toBeNull();
  });

  it('schedules the hourly orphan sweep', async () => {
    await worker.schedule(QUEUE.orphanSweep, ORPHAN_SWEEP_CRON);
    const s = await worker.getSchedule(QUEUE.orphanSweep);
    expect(s).toMatchObject({ name: QUEUE.orphanSweep, cron: ORPHAN_SWEEP_CRON });
  });

  it('a supervision (maintenance) pass completes as app_runtime without errors', async () => {
    await worker.supervise();
    await worker.supervise(QUEUE.ingest);
    expect(errors).toEqual([]);
  });

  it('has no pending background (BAM) DDL that app_runtime would have to run', async () => {
    const entries = await worker.getBamEntries();
    const pending = entries.filter(
      (e) => !['completed'].includes(String((e as { status?: unknown }).status)),
    );
    expect(pending).toEqual([]);
  });

  it('the api role (send only) starts and stops cleanly', async () => {
    const api = new PgBoss({ ...bossOptions(testEnv.TEST_DATABASE_URL_RUNTIME, 'api'), max: 1 });
    const apiErrors: unknown[] = [];
    api.on('error', (e: unknown) => apiErrors.push(e));
    await api.start();
    await ensureQueues(api);
    await api.stop({ graceful: false });
    expect(apiErrors).toEqual([]);
  });

  it('emitted no pg-boss errors', () => {
    expect(errors).toEqual([]);
  });
});

describe('ingest job expiry (derived from the rate limits)', () => {
  const defaults = {
    maxPages: 500,
    extractTimeoutSeconds: 180,
    rpm: 3,
    tpm: 9000,
    batchMaxTokens: 6000,
  };

  it('defaults to about 64 minutes: 300K tokens at 8K tokens/min, plus half again and extraction', () => {
    // 300K / 8K = 37.5 min (tokens bind: 50 requests at 2/min is only 25 min).
    // 37.5 min × 1.5 + 180 s extraction + 300 s = 3,855 s.
    expect(ingestExpireInSeconds(defaults)).toBe(3855);
    expect(DEFAULT_INGEST_EXPIRE_SECONDS).toBe(3855);
    expect(DEFAULT_INGEST_EXPIRE_SECONDS).toBeGreaterThanOrEqual(60 * 60);
    expect(DEFAULT_INGEST_EXPIRE_SECONDS).toBeLessThanOrEqual(75 * 60);
    const ingest = QUEUE_DEFINITIONS.find((d) => d.name === QUEUE.ingest);
    expect(ingest?.options.expireInSeconds).toBe(DEFAULT_INGEST_EXPIRE_SECONDS);
  });

  it('follows the configured limits, within 15 minutes and 24 hours', () => {
    // Requests bind when batches are small: 300 requests at 2/min = 150 min.
    expect(ingestExpireInSeconds({ ...defaults, batchMaxTokens: 1000 })).toBe(
      Math.ceil(180 + 150 * 60 * 1.5 + 300),
    );
    // Fewer pages, less time.
    expect(ingestExpireInSeconds({ ...defaults, maxPages: 100 })).toBeLessThan(3855);
    // A paid tier finishes quickly: the 15-minute floor applies.
    expect(ingestExpireInSeconds({ ...defaults, rpm: 2000, tpm: 3_000_000 })).toBe(900);
    // An absurdly low limit is capped.
    expect(ingestExpireInSeconds({ ...defaults, rpm: 1, tpm: 100 })).toBe(24 * 60 * 60);
  });

  it('the worker applies its derived expiry; the API leaves it; new jobs carry it', async () => {
    try {
      await ensureQueues(worker, { ingestExpireInSeconds: 5000 });
      expect(await worker.getQueue(QUEUE.ingest)).toMatchObject({ expireInSeconds: 5000 });

      // The API reads none of the settings: its ensureQueues keeps the worker's value.
      await ensureQueues(worker);
      expect(await worker.getQueue(QUEUE.ingest)).toMatchObject({ expireInSeconds: 5000 });

      // pg-boss copies the queue's expiry onto each job when it is sent.
      const userId = await createUser(pool);
      const versionId = randomUUID();
      await withUser(pool, userId, (tx) =>
        new JobSender(worker).sendIngest(tx, { userId, versionId }),
      );
      const { rows } = await pool.query<{ expire_seconds: number }>(
        `SELECT expire_seconds FROM pgboss.job WHERE name = $1 AND data ->> 'versionId' = $2`,
        [QUEUE.ingest, versionId],
      );
      expect(rows).toEqual([{ expire_seconds: 5000 }]);
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data ->> 'versionId' = $2`, [
        QUEUE.ingest,
        versionId,
      ]);
    } finally {
      await ensureQueues(worker, { ingestExpireInSeconds: DEFAULT_INGEST_EXPIRE_SECONDS });
    }
  });
});
