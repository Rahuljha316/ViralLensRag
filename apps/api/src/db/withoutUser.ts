import type { Pool, PoolClient } from 'pg';

/**
 * Runs `fn` in a transaction with NO user context. Under RLS such a transaction sees no
 * user-owned rows; it exists only to group calls to SECURITY DEFINER auth_* functions (for
 * example, creating a user and their first session atomically at signup).
 */
export async function withoutUser<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let destroy: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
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
