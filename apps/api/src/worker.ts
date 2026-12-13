// Worker entry point: validate config, check the database role, start pg-boss and the handlers.
import { loadDotenv, parseEnv, workerEnvSchema } from './config/env.js';
import { createPool } from './db/pool.js';
import { assertRuntimeRoleSafe } from './db/roleCheck.js';
import { createLogger } from './logger.js';
import { safeError, startupErrorMessage } from './logging/safeError.js';
import { createBoss, ensureQueues } from './modules/jobs/boss.js';
import { ingestExpireInSeconds } from './modules/jobs/queues.js';
import { registerWorkers } from './modules/jobs/worker.js';
import {
  createEmbeddingProvider,
  createEmbeddingRateLimiter,
} from './providers/embedding/index.js';
import { overriddenEndpoints } from './providers/llm/index.js';
import { startHeartbeat } from './heartbeat.js';
import { LocalDiskStorage } from './storage/LocalDiskStorage.js';

async function main(): Promise<void> {
  loadDotenv();
  const env = parseEnv(workerEnvSchema);
  const logger = createLogger(env.LOG_LEVEL);
  const pool = createPool(env.DATABASE_URL_RUNTIME, {
    applicationName: 'rag-worker',
    // Safe metadata only (class, code), never the driver's message.
    onIdleError: (err) => {
      logger.warn({ err: safeError(err) }, 'idle database connection lost');
    },
  });

  // Same guard as the API (PLAN.md §6).
  await assertRuntimeRoleSafe(pool);

  const storage = new LocalDiskStorage(env.STORAGE_DIR);
  await storage.init();

  const boss = createBoss(env.DATABASE_URL_RUNTIME, 'worker', logger);
  await boss.start();
  // The ingest job expiry follows the page limit and the embedding rate limits (queues.ts).
  const ingestExpireSeconds = ingestExpireInSeconds({
    maxPages: env.MAX_PAGES,
    extractTimeoutSeconds: env.EXTRACT_TIMEOUT_SECONDS,
    rpm: env.EMBEDDING_RPM,
    tpm: env.EMBEDDING_TPM,
    batchMaxTokens: env.EMBEDDING_BATCH_MAX_TOKENS,
  });
  await ensureQueues(boss, { ingestExpireInSeconds: ingestExpireSeconds });
  await registerWorkers({
    boss,
    pool,
    storage,
    logger,
    orphanGraceMs: env.ORPHAN_GRACE_MINUTES * 60 * 1000,
    // Document embeddings share the key's per-minute budget with the API (migration 0009).
    embedder: createEmbeddingProvider(env, { rateLimiter: createEmbeddingRateLimiter(env, pool) }),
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
  // Names only: a provider endpoint overridden by a *_BASE_URL setting (a local stand-in).
  logger.info(
    { endpointOverrides: overriddenEndpoints(env), ingestExpireSeconds },
    'worker started',
  );
  // Opt-in liveness file for a container health check (Docker sets WORKER_HEARTBEAT_FILE).
  const heartbeat = env.WORKER_HEARTBEAT_FILE
    ? startHeartbeat(env.WORKER_HEARTBEAT_FILE, logger)
    : null;

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'worker shutting down');
    heartbeat?.stop();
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
