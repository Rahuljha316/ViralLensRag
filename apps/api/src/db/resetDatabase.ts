import pg from 'pg';

/**
 * Drops every application object in a database so migrations can run from scratch.
 * Intended for the test database only; refuses any database whose name does not end in `_test`.
 * Runs as the database owner: dropping a schema it owns removes everything inside it, including
 * functions owned by app_auth / app_maint and the extensions installed in public.
 */
export async function resetDatabase(connectionString: string): Promise<void> {
  const client = new pg.Client({ connectionString, application_name: 'rag-reset' });
  await client.connect();
  try {
    const { rows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    if (!db.endsWith('_test')) {
      throw new Error(`Refusing to reset database "${db}": only *_test databases can be reset`);
    }
    await client.query(`
      DROP SCHEMA IF EXISTS pgboss CASCADE;
      DROP SCHEMA IF EXISTS app_meta CASCADE;
      DROP SCHEMA IF EXISTS public CASCADE;
      CREATE SCHEMA public AUTHORIZATION pg_database_owner;
    `);
  } finally {
    await client.end();
  }
}
