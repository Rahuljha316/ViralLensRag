import type { Pool, PoolClient } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import * as schema from './schema.js';

/**
 * A transaction running with a user context. Repositories accept only this object, never a pool,
 * so every query they issue is inside a transaction where RLS sees `app.user_id`.
 */
export interface UserTx {
  readonly userId: string;
  /** Drizzle bound to the transaction's connection. */
  readonly db: NodePgDatabase<typeof schema>;
  /** The raw connection, for SQL Drizzle cannot express and for pg-boss's `{ db }` adapter. */
  readonly client: PoolClient;
}

const userIdSchema = z.uuid();

/**
 * Runs `fn` in a transaction whose user context is `userId`:
 * BEGIN → set_config('app.user_id', userId, is_local = true) → fn → COMMIT (or ROLLBACK).
 *
 * The setting is transaction-local, so it vanishes at COMMIT/ROLLBACK and can never leak to the
 * next borrower of the pooled connection. Session-level SET is never used. If the connection is
 * left in an unknown state (ROLLBACK itself failed), it is destroyed instead of being returned.
 */
export async function withUser<T>(
  pool: Pool,
  userId: string,
  fn: (tx: UserTx) => Promise<T>,
): Promise<T> {
  const id = userIdSchema.parse(userId);
  const client = await pool.connect();
  let destroy: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_catalog.set_config('app.user_id', $1, true)", [id]);
    const result = await fn({ userId: id, db: drizzle({ client, schema }), client });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      destroy = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(destroy);
  }
}
