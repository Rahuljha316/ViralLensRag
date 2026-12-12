import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import type { AppConfig } from './config/appConfig.js';
import { errorHandler, notFoundHandler } from './http/errorHandler.js';
import { originCheck } from './http/originCheck.js';
import { createLogger } from './logger.js';
import { CredentialVerifier, argon2Hasher, type PasswordHasher } from './modules/auth/passwords.js';
import { authRouter } from './modules/auth/routes.js';

export interface AppDeps {
  /** Pool connected as app_runtime. */
  pool: Pool;
  config: AppConfig;
  logger?: Logger;
  hasher?: PasswordHasher;
}

export function createApp({
  pool,
  config,
  logger = createLogger('silent'),
  hasher = argon2Hasher,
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
  app.use('/api/auth', authRouter({ pool, config, hasher, verifier }));

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return { app, verifier };
}
