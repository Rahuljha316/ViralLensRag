// M0 test 2: the runtime role's direct access to users and sessions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import {
  PERMISSION_DENIED,
  createUser,
  expectSqlState,
  runtimePool,
  uniqueEmail,
} from '../helpers/db.js';

const pool = runtimePool();
let userA: string;
let userB: string;
const emailA = uniqueEmail('a');

beforeAll(async () => {
  userA = await createUser(pool, emailA);
  userB = await createUser(pool);
  await pool.query("SELECT auth_create_session($1, $2, now() + interval '1 hour')", [
    Buffer.alloc(32, 7),
    userA,
  ]);
});
afterAll(() => pool.end());

describe('users and sessions as app_runtime', () => {
  it('cannot read users.password_hash (alone or via *)', async () => {
    await expectSqlState(pool.query('SELECT password_hash FROM users'), PERMISSION_DENIED);
    await expectSqlState(pool.query('SELECT * FROM users'), PERMISSION_DENIED);
    await withUser(pool, userA, async ({ client }) => {
      await expectSqlState(client.query('SELECT password_hash FROM users'), PERMISSION_DENIED);
    });
  });

  it('cannot read or write sessions', async () => {
    await expectSqlState(pool.query('SELECT * FROM sessions'), PERMISSION_DENIED);
    await expectSqlState(pool.query('SELECT count(*) FROM sessions'), PERMISSION_DENIED);
    await expectSqlState(
      pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')",
        [Buffer.alloc(32, 1), userA],
      ),
      PERMISSION_DENIED,
    );
    await expectSqlState(pool.query('DELETE FROM sessions'), PERMISSION_DENIED);
  });

  it('cannot insert, update or delete users directly', async () => {
    await expectSqlState(
      pool.query("INSERT INTO users (email, password_hash) VALUES ('x@example.test', 'h')"),
      PERMISSION_DENIED,
    );
    // One statement per transaction: a failed statement aborts the rest of its transaction.
    for (const sql of ["UPDATE users SET email = 'y@example.test'", 'DELETE FROM users']) {
      await expectSqlState(
        withUser(pool, userA, ({ client }) => client.query(sql)),
        PERMISSION_DENIED,
      );
    }
  });

  it('sees no users without a user context', async () => {
    const { rows } = await pool.query('SELECT id, email, created_at FROM users');
    expect(rows).toEqual([]);
  });

  it("sees only its own user row in A's context", async () => {
    const rows = await withUser(pool, userA, async ({ client }) => {
      return (await client.query<{ id: string; email: string }>('SELECT id, email FROM users'))
        .rows;
    });
    expect(rows).toEqual([{ id: userA, email: emailA }]);

    const rowsB = await withUser(pool, userB, async ({ client }) => {
      return (await client.query<{ id: string }>('SELECT id FROM users WHERE id = $1', [userA]))
        .rows;
    });
    expect(rowsB).toEqual([]);
  });
});
