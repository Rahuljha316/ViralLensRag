// M0 test 5: the user context never survives on a pooled connection.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { createUser, runtimePool, seedGraph, type SeededGraph } from '../helpers/db.js';

// One connection, so A and B are guaranteed to share it.
const pool = runtimePool(1);
let a: SeededGraph;
let b: SeededGraph;

beforeAll(async () => {
  a = await seedGraph(pool, await createUser(pool));
  b = await seedGraph(pool, await createUser(pool));
});
afterAll(() => pool.end());

async function contextOutsideTx(): Promise<{
  setting: string | null;
  current: string | null;
  pid: number;
}> {
  const { rows } = await pool.query<{
    setting: string | null;
    current: string | null;
    pid: number;
  }>(
    "SELECT current_setting('app.user_id', true) AS setting, app_current_user() AS current, pg_backend_pid() AS pid",
  );
  const row = rows[0];
  if (!row) throw new Error('no row');
  return row;
}

describe('pooled connection reuse', () => {
  it('A then B on the same connection: B sees nothing of A', async () => {
    const first = await withUser(pool, a.userId, async ({ client }) => {
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;
      const docs = (await client.query<{ id: string }>('SELECT id FROM documents')).rows.map(
        (r) => r.id,
      );
      return { pid, docs };
    });
    expect(first.docs).toEqual([a.documentId]);

    const second = await withUser(pool, b.userId, async ({ client }) => {
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;
      const docs = (await client.query<{ id: string }>('SELECT id FROM documents')).rows.map(
        (r) => r.id,
      );
      const ctx = (await client.query<{ u: string }>('SELECT app_current_user() AS u')).rows[0]?.u;
      return { pid, docs, ctx };
    });
    expect(second.pid).toBe(first.pid);
    expect(second.ctx).toBe(b.userId);
    expect(second.docs).toEqual([b.documentId]);
  });

  it('after withUser, the same connection has no user context', async () => {
    await withUser(pool, a.userId, () => Promise.resolve(undefined));
    const ctx = await contextOutsideTx();
    expect(ctx.current).toBeNull();
    expect(ctx.setting === null || ctx.setting === '').toBe(true);
    const { rows } = await pool.query('SELECT id FROM documents');
    expect(rows).toEqual([]);
  });

  it('a failing callback rolls back and leaves no context behind', async () => {
    await expect(
      withUser(pool, a.userId, async ({ client }) => {
        await client.query("UPDATE documents SET title = 'changed' WHERE id = $1", [a.documentId]);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const ctx = await contextOutsideTx();
    expect(ctx.current).toBeNull();

    const title = await withUser(pool, a.userId, async ({ client }) => {
      return (
        await client.query<{ title: string }>('SELECT title FROM documents WHERE id = $1', [
          a.documentId,
        ])
      ).rows[0]?.title;
    });
    expect(title).toBe('Policy handbook');
  });

  it('a failing SQL statement rolls back and the connection is reusable', async () => {
    await expect(
      withUser(pool, a.userId, ({ client }) => client.query('SELECT 1/0')),
    ).rejects.toThrow(/division by zero/);
    const ctx = await contextOutsideTx();
    expect(ctx.current).toBeNull();
  });

  it('rejects a malformed user id before touching the database', async () => {
    await expect(
      withUser(pool, "x' OR true --", () => Promise.resolve(undefined)),
    ).rejects.toThrow();
    await expect(withUser(pool, '', () => Promise.resolve(undefined))).rejects.toThrow();
  });
});
