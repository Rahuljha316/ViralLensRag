// pg-boss schema is owned by app_owner; app_runtime can run a queue with DML only.
// (Transactional enqueue with { db } and the production queue options are verified in M2, V5.)
import { randomUUID } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { afterAll, describe, expect, it } from 'vitest';
import { runtimePool, testEnv } from '../helpers/db.js';

const pool = runtimePool(1);
afterAll(() => pool.end());

describe('pgboss schema', () => {
  it('is owned by app_owner, with every object in it owned by app_owner', async () => {
    const { rows } = await pool.query<{ owner: string; n: number }>(`
      SELECT pg_get_userbyid(nspowner) AS owner,
        (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = n.oid
           AND pg_get_userbyid(c.relowner) <> 'app_owner') +
        (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace = n.oid
           AND pg_get_userbyid(p.proowner) <> 'app_owner') AS n
      FROM pg_namespace n WHERE nspname = 'pgboss'`);
    expect(rows[0]).toEqual({ owner: 'app_owner', n: 0 });
  });

  it('app_runtime has no CREATE on pgboss and no TRUNCATE on its tables', async () => {
    const { rows } = await pool.query<{ create: boolean; truncate: number }>(`
      SELECT has_schema_privilege('pgboss', 'CREATE') AS create,
        (SELECT count(*)::int FROM pg_tables t
          WHERE t.schemaname = 'pgboss'
            AND has_table_privilege(format('%I.%I', t.schemaname, t.tablename), 'TRUNCATE')) AS truncate`);
    expect(rows[0]).toEqual({ create: false, truncate: 0 });
  });

  it('runs as app_runtime with migrate: false and createSchema: false (create queue, send, fetch, complete)', async () => {
    const boss = new PgBoss({
      connectionString: testEnv.TEST_DATABASE_URL_RUNTIME,
      schema: 'pgboss',
      migrate: false,
      createSchema: false,
      supervise: false,
      schedule: false,
      max: 2,
    });
    const errors: unknown[] = [];
    boss.on('error', (e) => errors.push(e));
    await boss.start();
    try {
      const queue = `m0-smoke-${randomUUID()}`;
      await boss.createQueue(queue);
      const id = await boss.send(queue, { versionId: randomUUID() });
      expect(id).toBeTruthy();
      const jobs = await boss.fetch(queue);
      expect(jobs.map((j) => j.id)).toEqual([id]);
      await boss.complete(
        queue,
        jobs.map((j) => j.id),
      );
    } finally {
      await boss.stop({ graceful: false });
    }
    expect(errors).toEqual([]);
  });
});
