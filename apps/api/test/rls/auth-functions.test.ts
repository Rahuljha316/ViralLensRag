// M0 test 3: authentication functions.
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  INVALID_PARAMETER,
  UNIQUE_VIOLATION,
  createUser,
  expectSqlState,
  runtimePool,
  uniqueEmail,
} from '../helpers/db.js';

const pool = runtimePool();
afterAll(() => pool.end());

const token = (): Buffer => randomBytes(32);

async function credentials(email: string): Promise<{ user_id: string; password_hash: string }[]> {
  const { rows } = await pool.query<{ user_id: string; password_hash: string }>(
    'SELECT user_id, password_hash FROM auth_get_credentials($1)',
    [email],
  );
  return rows;
}

async function resolve(t: Buffer, ttl = '1 hour'): Promise<string | null> {
  const { rows } = await pool.query<{ user_id: string | null }>(
    'SELECT auth_resolve_session($1, $2::interval) AS user_id',
    [t, ttl],
  );
  return rows[0]?.user_id ?? null;
}

async function createSession(t: Buffer, userId: string, expiresIn: string): Promise<void> {
  await pool.query('SELECT auth_create_session($1, $2, now() + $3::interval)', [
    t,
    userId,
    expiresIn,
  ]);
}

describe('auth_create_user', () => {
  it('creates a user and returns its id', async () => {
    const id = await createUser(pool);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects a duplicate email, including a case variant', async () => {
    const email = uniqueEmail('dup');
    await createUser(pool, email);
    await expectSqlState(createUser(pool, email), UNIQUE_VIOLATION);
    await expectSqlState(createUser(pool, email.toUpperCase()), UNIQUE_VIOLATION);
  });

  it('rejects an empty password hash', async () => {
    await expectSqlState(
      pool.query("SELECT auth_create_user($1, '')", [uniqueEmail()]),
      INVALID_PARAMETER,
    );
  });
});

describe('auth_get_credentials', () => {
  it('matches exactly, case-insensitively (citext equality), and never by pattern', async () => {
    const email = uniqueEmail('Exact');
    const id = await createUser(pool, email);

    const exact = await credentials(email);
    expect(exact).toHaveLength(1);
    expect(exact[0]?.user_id).toBe(id);
    expect(exact[0]?.password_hash).toMatch(/^\$argon2id\$/);

    expect((await credentials(email.toUpperCase()))[0]?.user_id).toBe(id);
    expect((await credentials(email.toLowerCase()))[0]?.user_id).toBe(id);

    expect(await credentials('%')).toEqual([]);
    expect(await credentials(`${email.slice(0, 6)}%`)).toEqual([]);
    expect(await credentials(email.replace(/^./, '_'))).toEqual([]);
    expect(await credentials(email.slice(0, -1))).toEqual([]);
    expect(await credentials(` ${email}`)).toEqual([]);
  });

  it('returns nothing for an unknown email', async () => {
    expect(await credentials(uniqueEmail('nobody'))).toEqual([]);
  });
});

describe('sessions', () => {
  it('create, resolve (slides expiry), expire, purge and delete', async () => {
    const userId = await createUser(pool);
    const sliding = token();
    const expiring = token();
    const purgeable = token();
    const deleted = token();

    await createSession(sliding, userId, '1.5 seconds');
    await createSession(expiring, userId, '1.5 seconds');
    await createSession(purgeable, userId, '1.5 seconds');
    await createSession(deleted, userId, '1 hour');

    // Resolving a live session returns its user and extends its expiry to now() + ttl.
    expect(await resolve(sliding, '1 hour')).toBe(userId);

    // Delete.
    expect(await resolve(deleted)).toBe(userId);
    await pool.query('SELECT auth_delete_session($1)', [deleted]);
    expect(await resolve(deleted)).toBeNull();

    await sleep(1_800);

    expect(await resolve(sliding)).toBe(userId); // was extended
    expect(await resolve(expiring)).toBeNull(); // expired

    const { rows } = await pool.query<{ n: number }>('SELECT auth_purge_expired_sessions() AS n');
    expect(rows[0]?.n).toBeGreaterThanOrEqual(1); // at least `purgeable`
    expect(await resolve(purgeable)).toBeNull();
    expect(await resolve(sliding)).toBe(userId); // purge leaves live sessions alone
  });

  it('returns null for an unknown token', async () => {
    expect(await resolve(token())).toBeNull();
  });

  it('rejects a session that is already expired', async () => {
    const userId = await createUser(pool);
    await expectSqlState(createSession(token(), userId, '-1 second'), INVALID_PARAMETER);
  });

  it('rejects an out-of-range ttl', async () => {
    await expectSqlState(resolve(token(), '1 second'), INVALID_PARAMETER);
    await expectSqlState(resolve(token(), '31 days'), INVALID_PARAMETER);
  });

  it('rejects a token hash that is not 32 bytes', async () => {
    const userId = await createUser(pool);
    await expectSqlState(createSession(Buffer.alloc(16), userId, '1 hour'), '23514');
  });
});
