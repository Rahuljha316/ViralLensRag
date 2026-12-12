import {
  loginRequestSchema,
  signupRequestSchema,
  type AuthResponse,
  type PublicUser,
} from '@app/shared';
import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Pool } from 'pg';
import type { z } from 'zod';
import type { AppConfig } from '../../config/appConfig.js';
import { withUser } from '../../db/withUser.js';
import { withoutUser } from '../../db/withoutUser.js';
import { HttpError, sendError } from '../../http/errors.js';
import { clearSessionCookie, readSessionCookie, setSessionCookie } from './cookies.js';
import { getAuth, requireAuth } from './middleware.js';
import type { CredentialVerifier, PasswordHasher } from './passwords.js';
import {
  EmailTakenError,
  createSession,
  createUser,
  deleteSession,
  getCredentials,
  getProfile,
} from './repository.js';
import { hashCookieValue, newSessionToken } from './tokens.js';

export interface AuthRouterDeps {
  pool: Pool;
  config: AppConfig;
  hasher: PasswordHasher;
  verifier: CredentialVerifier;
}

/** Validates a JSON body. Error details name fields and rules, never echo values. */
function parseBody<S extends z.ZodType>(schema: S, req: Request): z.infer<S> {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    throw new HttpError(
      400,
      'validation_failed',
      'The request is invalid.',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

function limiter(windowMs: number, limit: number, skipSuccessfulRequests: boolean) {
  return rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      sendError(res, 429, 'rate_limited', 'Too many attempts. Please try again later.');
    },
  });
}

export function authRouter({ pool, config, hasher, verifier }: AuthRouterDeps): Router {
  const router = Router();

  /** Reads `userId`'s profile inside that user's context (RLS). */
  async function profileOf(userId: string): Promise<PublicUser> {
    const profile = await withUser(pool, userId, getProfile);
    if (!profile) throw new Error('user not visible in its own context');
    return profile;
  }

  /** Revokes the session in the request's cookie, if any (login rotation and logout). */
  async function revokeCurrentSession(req: Request): Promise<void> {
    const tokenHash = hashCookieValue(readSessionCookie(req, config));
    if (tokenHash) await deleteSession(pool, tokenHash);
  }

  router.post(
    '/signup',
    limiter(60 * 60 * 1000, config.signupRateLimitPerHour, false),
    async (req: Request, res: Response) => {
      const { email, password } = parseBody(signupRequestSchema, req);
      const passwordHash = await hasher.hash(password);
      const token = newSessionToken();

      let userId: string;
      try {
        // User and first session commit together.
        userId = await withoutUser(pool, async (client) => {
          const id = await createUser(client, email, passwordHash);
          await createSession(client, token.hash, id, config.sessionTtlHours);
          return id;
        });
      } catch (err) {
        if (err instanceof EmailTakenError) {
          throw new HttpError(409, 'email_taken', 'An account with this email already exists.');
        }
        throw err;
      }

      await revokeCurrentSession(req);
      setSessionCookie(res, config, token.cookieValue);
      const body: AuthResponse = { user: await profileOf(userId) };
      res.status(201).json(body);
    },
  );

  router.post(
    '/login',
    limiter(15 * 60 * 1000, config.loginRateLimitPer15Min, true),
    async (req: Request, res: Response) => {
      const { email, password } = parseBody(loginRequestSchema, req);
      const credentials = await getCredentials(pool, email);
      const ok = await verifier.verify(credentials?.passwordHash, password);
      if (!credentials || !ok) {
        throw new HttpError(401, 'invalid_credentials', 'Invalid email or password.');
      }

      // Rotate: a new token on every login; the session the browser held before is revoked.
      await revokeCurrentSession(req);
      const token = newSessionToken();
      await createSession(pool, token.hash, credentials.userId, config.sessionTtlHours);
      setSessionCookie(res, config, token.cookieValue);
      const body: AuthResponse = { user: await profileOf(credentials.userId) };
      res.status(200).json(body);
    },
  );

  router.post('/logout', async (req: Request, res: Response) => {
    await revokeCurrentSession(req);
    clearSessionCookie(res, config);
    res.status(204).end();
  });

  router.get('/me', requireAuth(pool, config), async (req: Request, res: Response) => {
    const profile = await getAuth(req).withUser(getProfile);
    if (!profile) throw new HttpError(401, 'unauthenticated', 'Authentication required.');
    const body: AuthResponse = { user: profile };
    res.status(200).json(body);
  });

  return router;
}
