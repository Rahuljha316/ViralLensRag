// M2 / V5: the production pg-boss configuration runs as app_runtime without any DDL.
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bossOptions, ensureQueues } from '../../src/modules/jobs/boss.js';
import { ORPHAN_SWEEP_CRON, QUEUE, QUEUE_DEFINITIONS } from '../../src/modules/jobs/queues.js';
import { runtimePool, testEnv } from '../helpers/db.js';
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
