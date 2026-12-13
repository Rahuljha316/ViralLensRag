// Worker entry point: validate config, check the database role, start pg-boss and the handlers.
import { loadDotenv, parseEnv, workerEnvSchema } from './config/env.js';
import { createPool } from './db/pool.js';
import { assertRuntimeRoleSafe } from './db/roleCheck.js';
import { createLogger } from './logger.js';
import { safeError, startupErrorMessage } from './logging/safeError.js';
import { createBoss, ensureQueues } from './modules/jobs/boss.js';
import { registerWorkers } from './modules/jobs/worker.js';
import { createEmbeddingProvider } from './providers/embedding/index.js';
import { LocalDiskStorage } from './storage/LocalDiskStorage.js';

async function main(): Promise<void> {
  loadDotenv();
  const env = parseEnv(workerEnvSchema);
  const logger = createLogger(env.LOG_LEVEL);
  const pool = createPool(env.DATABASE_URL_RUNTIME, { applicationName: 'rag-worker' });

  // Same guard as the API (PLAN.md §6).
  await assertRuntimeRoleSafe(pool);

  const storage = new LocalDiskStorage(env.STORAGE_DIR);
  await storage.init();

  const boss = createBoss(env.DATABASE_URL_RUNTIME, 'worker', logger);
  await boss.start();
  await ensureQueues(boss);
  await registerWorkers({
    boss,
    pool,
    storage,
    logger,
    orphanGraceMs: env.ORPHAN_GRACE_MINUTES * 60 * 1000,
    embedder: createEmbeddingProvider(env),
    ingestLimits: {
      maxPages: env.MAX_PAGES,
      maxFileBytes: env.MAX_FILE_BYTES,
      extractTimeoutMs: env.EXTRACT_TIMEOUT_SECONDS * 1000,
      extractMaxHeapMb: env.EXTRACT_MAX_HEAP_MB,
    },
    reconcile: {
      staleAfterMs: env.RECONCILE_STALE_MINUTES * 60 * 1000,
      giveUpAfterMs: env.RECONCILE_GIVE_UP_HOURS * 60 * 60 * 1000,
    },
  });
  logger.info('worker started');

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'worker shutting down');
    void boss
      .stop({ graceful: true, timeout: 30_000 })
      .then(() => pool.end())
      .then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  // Configuration and role-check errors are written for operators; anything else (driver or
  // provider errors) is summarised without its message.
  console.error(startupErrorMessage(err) ?? JSON.stringify(safeError(err)));
  process.exit(1);
});
