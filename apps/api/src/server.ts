// HTTP entry point: validate config, check the database role, then listen.
import { appConfigFromEnv } from './config/appConfig.js';
import { httpEnvSchema, loadDotenv, parseEnv } from './config/env.js';
import { createApp } from './app.js';
import { createPool } from './db/pool.js';
import { assertRuntimeRoleSafe } from './db/roleCheck.js';
import { createLogger } from './logger.js';
import { purgeExpiredSessions } from './modules/auth/repository.js';

const PURGE_INTERVAL_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  loadDotenv();
  const env = parseEnv(httpEnvSchema);
  const logger = createLogger(env.LOG_LEVEL);
  const pool = createPool(env.DATABASE_URL_RUNTIME, { applicationName: 'rag-api' });

  // Refuse to start as a role that could bypass RLS or owns anything (PLAN.md §6).
  await assertRuntimeRoleSafe(pool);

  const { app, verifier } = createApp({ pool, config: appConfigFromEnv(env), logger });
  await verifier.warmUp();

  // Expired sessions are also removed when presented; this sweeps the ones never seen again.
  const purge = setInterval(() => {
    purgeExpiredSessions(pool)
      .then((n) => {
        if (n > 0) logger.info({ purged: n }, 'purged expired sessions');
      })
      .catch((err: unknown) => {
        logger.error({ err }, 'session purge failed');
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
      void pool.end().then(() => process.exit(0));
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
