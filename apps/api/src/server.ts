// HTTP entry point: validate config, check the database role, then listen.
import { appConfigFromEnv, chatConfigFromEnv } from './config/appConfig.js';
import { chatEnvSchema, httpEnvSchema, loadDotenv, parseEnv } from './config/env.js';
import { createApp } from './app.js';
import { createPool } from './db/pool.js';
import { assertRuntimeRoleSafe } from './db/roleCheck.js';
import { createLogger } from './logger.js';
import { safeError, startupErrorMessage } from './logging/safeError.js';
import { purgeExpiredSessions } from './modules/auth/repository.js';
import { JobSender, createBoss, ensureQueues } from './modules/jobs/boss.js';
import { ingestExpireFromEnv } from './modules/jobs/queues.js';
import {
  createEmbeddingProvider,
  createEmbeddingRateLimiter,
} from './providers/embedding/index.js';
import { createLlmProvider, llmSelection, overriddenEndpoints } from './providers/llm/index.js';
import { LocalDiskStorage } from './storage/LocalDiskStorage.js';

const PURGE_INTERVAL_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  loadDotenv();
  const env = parseEnv(httpEnvSchema);
  // Question answering needs VOYAGE_API_KEY and the key of the selected LLM provider
  // (LLM_PROVIDER, default gemini), plus the fallback's key only if LLM_FALLBACK_PROVIDER is set.
  const chatEnv = parseEnv(chatEnvSchema);
  const logger = createLogger(env.LOG_LEVEL);
  const llm = llmSelection(chatEnv);
  logger.info(
    {
      llmPrimary: { provider: llm.provider, model: llm.model },
      llmFallback: llm.fallback,
      // Names only: a provider endpoint overridden by a *_BASE_URL setting (a local stand-in).
      endpointOverrides: overriddenEndpoints(chatEnv),
    },
    'llm providers configured',
  );
  const pool = createPool(env.DATABASE_URL_RUNTIME, {
    applicationName: 'rag-api',
    // Safe metadata only (class, code), never the driver's message.
    onIdleError: (err) => {
      logger.warn({ err: safeError(err) }, 'idle database connection lost');
    },
  });

  // Refuse to start as a role that could bypass RLS or owns anything (PLAN.md §6).
  await assertRuntimeRoleSafe(pool);

  const storage = new LocalDiskStorage(env.STORAGE_DIR);
  await storage.init();

  // Send-only pg-boss instance (no supervision, no cron), as app_runtime.
  const boss = createBoss(env.DATABASE_URL_RUNTIME, 'api', logger);
  await boss.start();
  // Same expiry as the worker computes, so an upload sent before the worker starts gets it too.
  await ensureQueues(boss, { ingestExpireInSeconds: ingestExpireFromEnv(chatEnv) });

  const { app, verifier } = createApp({
    pool,
    config: appConfigFromEnv(env, chatConfigFromEnv(chatEnv)),
    logger,
    storage,
    jobs: new JobSender(boss),
    // Query embeddings share the key's per-minute budget with the worker (migration 0009).
    embedder: createEmbeddingProvider(chatEnv, {
      rateLimiter: createEmbeddingRateLimiter(chatEnv, pool),
    }),
    llm: createLlmProvider(chatEnv, logger),
    providers: {
      embeddings: 'voyage',
      llm: llm.provider,
      llmFallback: llm.fallback?.provider ?? null,
    },
  });
  await verifier.warmUp();

  // Expired sessions are also removed when presented; this sweeps the ones never seen again.
  const purge = setInterval(() => {
    purgeExpiredSessions(pool)
      .then((n) => {
        if (n > 0) logger.info({ purged: n }, 'purged expired sessions');
      })
      .catch((err: unknown) => {
        logger.error({ err: safeError(err) }, 'session purge failed');
      });
  }, PURGE_INTERVAL_MS);
  purge.unref();

  const server = app.listen(env.API_PORT, env.API_HOST, () => {
    logger.info({ host: env.API_HOST, port: env.API_PORT }, 'api listening');
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'shutting down');
    clearInterval(purge);
    server.close(() => {
      void boss
        .stop({ graceful: true, timeout: 10_000 })
        .then(() => pool.end())
        .then(() => process.exit(0));
    });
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
