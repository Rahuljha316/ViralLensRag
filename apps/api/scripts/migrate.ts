// Applies migrations to the development database as app_owner.
import { dbEnvSchema, loadDotenv, parseEnv } from '../src/config/env.js';
import { migrate } from '../src/db/migrate.js';

loadDotenv();
const env = parseEnv(dbEnvSchema);

try {
  const { applied, skipped } = await migrate(env.DATABASE_URL_OWNER, (m) => {
    console.log(`[migrate] ${m}`);
  });
  console.log(`[migrate] done: ${applied.length} applied, ${skipped.length} already applied`);
} catch (err) {
  console.error(`[migrate] ${(err as Error).message}`);
  process.exitCode = 1;
}
