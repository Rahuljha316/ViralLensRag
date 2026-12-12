// Resets rag_test and applies all migrations from scratch before the suite runs, so every run
// also proves the migrations work on an empty database.
import { loadDotenv, parseEnv, testDbEnvSchema } from '../../src/config/env.js';
import { migrate } from '../../src/db/migrate.js';
import { resetDatabase } from '../../src/db/resetDatabase.js';

export default async function setup(): Promise<void> {
  loadDotenv();
  const env = parseEnv(testDbEnvSchema);
  await resetDatabase(env.TEST_DATABASE_URL_OWNER);
  await migrate(env.TEST_DATABASE_URL_OWNER);
}
