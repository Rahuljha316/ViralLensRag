import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { sendError } from './errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence for state-changing requests (PLAN.md §14), alongside SameSite=Lax cookies.
 *
 * - `Origin` present: it must be one of the allowed origins.
 * - `Origin` absent: browsers send it on every cross-origin POST, so a request without it is
 *   either a non-browser client (no ambient cookies to abuse) or an old browser. As a second
 *   signal, `Sec-Fetch-Site`, when present, must be `same-origin`, `same-site` or `none`.
 */
export function originCheck(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site');
    const ok =
      origin !== undefined
        ? allowed.has(origin)
        : fetchSite === undefined || ['same-origin', 'same-site', 'none'].includes(fetchSite);
    if (!ok) {
      sendError(res, 403, 'forbidden_origin', 'Request origin not allowed.');
      return;
    }
    next();
  };
}
