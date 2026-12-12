import type { PublicUser } from '@app/shared';
import type { Pool, PoolClient } from 'pg';
import type { UserTx } from '../../db/withUser.js';

/**
 * Authentication data access. Users and sessions are reached only through the SECURITY DEFINER
 * auth_* functions (PLAN.md §6, D5): the runtime role has no grant on `sessions` or on
 * `users.password_hash`. These calls need no user context because the caller is not yet known.
 */
type Queryable = Pool | PoolClient;

export class EmailTakenError extends Error {
  override readonly name = 'EmailTakenError';
}

const UNIQUE_VIOLATION = '23505';

export async function createUser(
  db: Queryable,
  email: string,
  passwordHash: string,
): Promise<string> {
  try {
    const { rows } = await db.query<{ id: string }>(
      'SELECT public.auth_create_user($1, $2) AS id',
      [email, passwordHash],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('auth_create_user returned no id');
    return id;
  } catch (err) {
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw new EmailTakenError();
    throw err;
  }
}

export async function getCredentials(
  db: Queryable,
  email: string,
): Promise<{ userId: string; passwordHash: string } | undefined> {
  const { rows } = await db.query<{ user_id: string; password_hash: string }>(
    'SELECT user_id, password_hash FROM public.auth_get_credentials($1)',
    [email],
  );
  const row = rows[0];
  return row ? { userId: row.user_id, passwordHash: row.password_hash } : undefined;
}

export async function createSession(
  db: Queryable,
  tokenHash: Buffer,
  userId: string,
  ttlHours: number,
): Promise<void> {
  await db.query(
    'SELECT public.auth_create_session($1, $2, pg_catalog.now() + make_interval(hours => $3))',
    [tokenHash, userId, ttlHours],
  );
}

/** Returns the session's user id and slides its expiry, or undefined if unknown or expired. */
export async function resolveSession(
  db: Queryable,
  tokenHash: Buffer,
  ttlHours: number,
): Promise<string | undefined> {
  const { rows } = await db.query<{ user_id: string | null }>(
    'SELECT public.auth_resolve_session($1, make_interval(hours => $2)) AS user_id',
    [tokenHash, ttlHours],
  );
  return rows[0]?.user_id ?? undefined;
}

export async function deleteSession(db: Queryable, tokenHash: Buffer): Promise<void> {
  await db.query('SELECT public.auth_delete_session($1)', [tokenHash]);
}

export async function purgeExpiredSessions(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    'SELECT public.auth_purge_expired_sessions() AS n',
  );
  return rows[0]?.n ?? 0;
}

/**
 * Reads the signed-in user's profile through RLS. The runtime role may read only
 * (id, email, created_at) of its own row; password_hash is not granted.
 */
export async function getProfile(tx: UserTx): Promise<PublicUser | undefined> {
  const { rows } = await tx.client.query<{ id: string; email: string; created_at: Date }>(
    'SELECT id, email, created_at FROM public.users WHERE id = public.app_current_user()',
  );
  const row = rows[0];
  return row
    ? { id: row.id, email: row.email, createdAt: row.created_at.toISOString() }
    : undefined;
}
