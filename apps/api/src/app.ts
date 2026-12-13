import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { ProvidersResponse } from '@app/shared';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import type { AppConfig } from './config/appConfig.js';
import { errorHandler, notFoundHandler } from './http/errorHandler.js';
import { originCheck } from './http/originCheck.js';
import { createLogger } from './logger.js';
import { safeError } from './logging/safeError.js';
import { CredentialVerifier, argon2Hasher, type PasswordHasher } from './modules/auth/passwords.js';
import { authRouter } from './modules/auth/routes.js';
import { chatRouter } from './modules/chat/routes.js';
import { documentsRouter } from './modules/documents/routes.js';
import type { JobSender } from './modules/jobs/boss.js';
import type { EmbeddingProvider } from './providers/embedding/types.js';
import type { LlmProvider } from './providers/llm/types.js';
import type { StorageAdapter } from './storage/StorageAdapter.js';

export interface AppDeps {
  /** Pool connected as app_runtime. */
  pool: Pool;
  config: AppConfig;
  logger?: Logger;
  hasher?: PasswordHasher;
  /**
   * File storage and job sender for the documents API. The server always passes both; tests of
   * modules that do not need them (auth) may leave them out, and then /api/documents is absent.
   */
  storage?: StorageAdapter;
  jobs?: JobSender;
  /**
   * Query embedder and LLM for question answering (M4). The server always passes both; without
   * them /api/conversations is absent.
   */
  embedder?: EmbeddingProvider;
  llm?: LlmProvider;
  /**
   * Which providers receive document text, served at GET /api/meta/providers for the data-use
   * notice (names only). The server always passes it; without it the route is absent.
   */
  providers?: ProvidersResponse;
}

export function createApp({
  pool,
  config,
  logger = createLogger('silent'),
  hasher = argon2Hasher,
  storage,
  jobs,
  embedder,
  llm,
  providers,
}: AppDeps): {
  app: Express;
  verifier: CredentialVerifier;
} {
  const app = express();
  const verifier = new CredentialVerifier(hasher);

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    pinoHttp({
      logger,
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          // Path only: query strings are not logged.
          path: req.url.split('?')[0],
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
        // pino-http logs failed requests with `err`; same safe summary as the app logger.
        err: safeError,
      },
    }),
  );
  app.use(helmet());
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(cookieParser());
  app.use(express.json({ limit: '16kb' }));
  app.use(originCheck(config.appOrigins));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });
  if (providers) {
    // Public: shown on the signup page before an account exists. Provider names only.
    app.get('/api/meta/providers', (_req, res) => {
      res.json(providers);
    });
  }
  app.use('/api/auth', authRouter({ pool, config, hasher, verifier }));
  if (storage && jobs) {
    app.use('/api/documents', documentsRouter({ pool, config, storage, jobs, logger }));
  }
  if (embedder && llm) {
    app.use('/api/conversations', chatRouter({ pool, config, embedder, llm, logger }));
  }

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return { app, verifier };
}
