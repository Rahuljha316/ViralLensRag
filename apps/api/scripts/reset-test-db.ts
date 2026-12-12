// Drops and re-migrates the test database (rag_test). Vitest's global setup does the same.
import { loadDotenv, parseEnv, testDbEnvSchema } from '../src/config/env.js';
import { migrate } from '../src/db/migrate.js';
import { resetDatabase } from '../src/db/resetDatabase.js';

loadDotenv();
const env = parseEnv(testDbEnvSchema);

try {
  await resetDatabase(env.TEST_DATABASE_URL_OWNER);
  const { applied } = await migrate(env.TEST_DATABASE_URL_OWNER);
  console.log(`[reset:test] test database reset; ${applied.length} migrations applied`);
} catch (err) {
  console.error(`[reset:test] ${(err as Error).message}`);
  process.exitCode = 1;
}
