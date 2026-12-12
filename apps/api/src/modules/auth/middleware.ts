import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import type { AppConfig } from '../../config/appConfig.js';
import { withUser, type UserTx } from '../../db/withUser.js';
import { unauthenticated } from '../../http/errors.js';
import { clearSessionCookie, readSessionCookie, setSessionCookie } from './cookies.js';
import { resolveSession } from './repository.js';
import { hashCookieValue } from './tokens.js';

/**
 * The authenticated caller. The user id comes only from a resolved session; nothing in the request
 * (headers, body, query, params) can set it. Route handlers reach the database through
 * `withUser`, which is bound to this id, so every query runs under RLS as this user.
 */
export interface AuthContext {
  readonly userId: string;
  withUser<T>(fn: (tx: UserTx) => Promise<T>): Promise<T>;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express's augmentation point.
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Resolves the session cookie and attaches `req.auth`, or responds 401. A valid session's expiry
 * slides forward in the database and the cookie's Max-Age is refreshed to match. An invalid,
 * unknown or expired cookie is cleared.
 */
export function requireAuth(pool: Pool, config: AppConfig): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const cookieValue = readSessionCookie(req, config);
    const tokenHash = hashCookieValue(cookieValue);
    const userId = tokenHash
      ? await resolveSession(pool, tokenHash, config.sessionTtlHours)
      : undefined;

    if (!userId) {
      if (cookieValue !== undefined) clearSessionCookie(res, config);
      next(unauthenticated());
      return;
    }

    setSessionCookie(res, config, cookieValue as string);
    req.auth = {
      userId,
      withUser: (fn) => withUser(pool, userId, fn),
    };
    next();
  };
}

/** Returns the caller's context; for handlers mounted behind `requireAuth`. */
export function getAuth(req: Request): AuthContext {
  if (!req.auth) throw unauthenticated();
  return req.auth;
}
