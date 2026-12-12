import type { CookieOptions, Request, Response } from 'express';
import type { AppConfig } from '../../config/appConfig.js';

/**
 * Session cookie. With Secure (production) it uses the __Host- prefix, which the browser accepts
 * only from a secure origin, with Path=/ and no Domain, so a sibling subdomain cannot set it.
 */
export function sessionCookieName(config: AppConfig): string {
  return config.secureCookies ? '__Host-session' : 'session';
}

function baseOptions(config: AppConfig): CookieOptions {
  return { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/' };
}

export function setSessionCookie(res: Response, config: AppConfig, value: string): void {
  res.cookie(sessionCookieName(config), value, {
    ...baseOptions(config),
    maxAge: config.sessionTtlHours * 3_600_000,
  });
}

export function clearSessionCookie(res: Response, config: AppConfig): void {
  res.clearCookie(sessionCookieName(config), baseOptions(config));
}

export function readSessionCookie(req: Request, config: AppConfig): unknown {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  return cookies?.[sessionCookieName(config)];
}
