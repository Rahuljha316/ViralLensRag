import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { getConstructionPlans } from 'pg-boss';

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

/** Line in a migration file that installs pg-boss's DDL before the file's own SQL runs. */
const PGBOSS_INSTALL_MARKER = /^--\s*@pgboss:install\s*$/m;
export const PGBOSS_SCHEMA = 'pgboss';

/** Arbitrary constant key for the session-level advisory lock that serialises migrators. */
const MIGRATION_LOCK_KEY = 728_461_337;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

async function loadMigrations(dir: string): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), 'utf8');
      const checksum = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
      return { name, sql, checksum };
    }),
  );
}

/**
 * Applies pending SQL migrations in filename order. Must connect as the owner role (app_owner).
 * Each migration runs in its own transaction together with its bookkeeping row. Applied
 * migrations are verified by checksum so an edited migration is detected rather than ignored.
 */
export async function migrate(
  connectionString: string,
  log: (msg: string) => void = () => undefined,
  dir: string = MIGRATIONS_DIR,
): Promise<MigrationResult> {
  const client = new pg.Client({ connectionString, application_name: 'rag-migrate' });
  await client.connect();
  const result: MigrationResult = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS app_meta;
      REVOKE ALL ON SCHEMA app_meta FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS app_meta.schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM app_meta.schema_migrations',
    );
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const m of await loadMigrations(dir)) {
      const previous = applied.get(m.name);
      if (previous !== undefined) {
        if (previous !== m.checksum) {
          throw new Error(`Migration ${m.name} was modified after it was applied`);
        }
        result.skipped.push(m.name);
        continue;
      }

      if (PGBOSS_INSTALL_MARKER.test(m.sql)) await installPgBoss(client, log);

      try {
        await client.query('BEGIN');
        await client.query(m.sql);
        await client.query(
          'INSERT INTO app_meta.schema_migrations (name, checksum) VALUES ($1, $2)',
          [m.name, m.checksum],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`, { cause: err });
      }
      result.applied.push(m.name);
      log(`applied ${m.name}`);
    }
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await client.end();
  }
}

/** Installs the pg-boss schema as the connected (owner) role unless it is already installed. */
async function installPgBoss(client: pg.Client, log: (msg: string) => void): Promise<void> {
  const { rows } = await client.query<{ installed: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS installed',
    [`${PGBOSS_SCHEMA}.version`],
  );
  if (rows[0]?.installed) return;
  // The construction plan contains its own BEGIN ... COMMIT.
  await client.query(getConstructionPlans(PGBOSS_SCHEMA));
  log(`installed pg-boss schema "${PGBOSS_SCHEMA}"`);
}
