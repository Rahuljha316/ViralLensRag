import pg from 'pg';

/**
 * Drops every application object in a database so migrations can run from scratch.
 * Intended for the test database only; refuses any database whose name does not end in `_test`.
 *
 * Runs as app_owner. The public schema itself is kept, because it holds the superuser-created
 * `vector` extension, which app_owner could not recreate. Instead this drops the pgboss and
 * app_meta schemas, every table in public, and every non-extension function in public; functions
 * owned by app_auth / app_maint are dropped under SET ROLE (app_owner has SET, not INHERIT).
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
      DO $$
      DECLARE
        r record;
      BEGIN
        DROP SCHEMA IF EXISTS pgboss CASCADE;
        DROP SCHEMA IF EXISTS app_meta CASCADE;

        FOR r IN
          SELECT c.relname FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        LOOP
          EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.relname);
        END LOOP;

        FOR r IN
          SELECT p.oid::regprocedure AS fn, pg_catalog.pg_get_userbyid(p.proowner) AS owner
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_depend d
              WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid
                AND d.deptype = 'e'
            )
        LOOP
          EXECUTE format('SET LOCAL ROLE %I', r.owner);
          EXECUTE format('DROP FUNCTION %s', r.fn);
          RESET ROLE;
        END LOOP;
      END
      $$;
    `);
  } finally {
    await client.end();
  }
}
