// M2 / V5: pg-boss send({ db: fromDrizzle(tx.db, sql) }) runs inside the withUser transaction.
import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { JobSender, bossDb } from '../../src/modules/jobs/boss.js';
import { QUEUE } from '../../src/modules/jobs/queues.js';
import { newStorageKey } from '../../src/storage/keys.js';
import { createUser, runtimePool } from '../helpers/db.js';
import { jobsWhere, startBoss } from '../helpers/documents.js';

const pool = runtimePool(4);
let boss: PgBoss;
let errors: unknown[];
let jobs: JobSender;
let userId: string;

beforeAll(async () => {
  ({ boss, errors } = await startBoss('api'));
  jobs = new JobSender(boss);
  userId = await createUser(pool);
});
afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
});

class Rollback extends Error {}

describe('transactional enqueue (D6, V5)', () => {
  it('a job sent in a committed withUser transaction exists after commit', async () => {
    const versionId = randomUUID();
    const id = await withUser(pool, userId, (tx) => jobs.sendIngest(tx, { userId, versionId }));
    expect(id).toBeTruthy();
    const rows = await jobsWhere(pool, 'versionId', versionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      name: QUEUE.ingest,
      data: { userId, versionId },
      singleton_key: versionId,
      state: 'created',
      // Queue-level options are inherited by the job.
      dead_letter: QUEUE.ingestDead,
      retry_limit: 3,
    });
  });

  it('a job sent in a rolled-back transaction never exists', async () => {
    const versionId = randomUUID();
    let sentId: string | null = null;
    await expect(
      withUser(pool, userId, async (tx) => {
        sentId = await jobs.sendIngest(tx, { userId, versionId });
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(sentId).toBeTruthy(); // the insert itself succeeded inside the transaction
    expect(await jobsWhere(pool, 'versionId', versionId)).toEqual([]);
  });

  it('the insert runs on the transaction connection: visible inside, invisible outside until commit', async () => {
    const storageKey = newStorageKey();
    await withUser(pool, userId, async (tx) => {
      const [pidRow] = (await tx.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows;
      await jobs.sendDeleteFile(tx, { storageKey });

      const inside = await tx.client.query(
        "SELECT 1 FROM pgboss.job WHERE data->>'storageKey' = $1",
        [storageKey],
      );
      expect(inside.rows).toHaveLength(1);
      // Another connection cannot see the uncommitted job.
      expect(await jobsWhere(pool, 'storageKey', storageKey)).toEqual([]);
      // Still the same backend after the send (no connection switch).
      const [after] = (await tx.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows;
      expect(after?.pid).toBe(pidRow?.pid);
    });
    expect(await jobsWhere(pool, 'storageKey', storageKey)).toHaveLength(1);
  });

  it('if the transaction fails after the send, the job and the row both roll back', async () => {
    const versionId = randomUUID();
    await expect(
      withUser(pool, userId, async (tx) => {
        await jobs.sendIngest(tx, { userId, versionId });
        // Fails at the database: violates the title CHECK.
        await tx.client.query("INSERT INTO documents (user_id, title) VALUES ($1, '')", [userId]);
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await jobsWhere(pool, 'versionId', versionId)).toEqual([]);
  });

  it('stately + singletonKey: a second ingest for the same queued version is not duplicated', async () => {
    const versionId = randomUUID();
    const first = await withUser(pool, userId, (tx) => jobs.sendIngest(tx, { userId, versionId }));
    const second = await withUser(pool, userId, (tx) => jobs.sendIngest(tx, { userId, versionId }));
    expect(first).toBeTruthy();
    expect(second).toBeNull();
    expect(await jobsWhere(pool, 'versionId', versionId)).toHaveLength(1);
  });

  it('refuses an ingest payload for a user other than the transaction user', async () => {
    const other = randomUUID();
    await expect(
      withUser(pool, userId, (tx) =>
        jobs.sendIngest(tx, { userId: other, versionId: randomUUID() }),
      ),
    ).rejects.toThrow('does not match');
  });

  it('a send to a queue that does not exist fails and aborts the transaction', async () => {
    const marker = randomUUID();
    await expect(
      withUser(pool, userId, async (tx) => {
        await boss.send(`missing-${marker}`, { marker }, { db: bossDb(tx) });
      }),
    ).rejects.toThrow();
    expect(await jobsWhere(pool, 'marker', marker)).toEqual([]);
  });

  it('emitted no pg-boss errors', () => {
    expect(errors).toEqual([]);
  });
});
