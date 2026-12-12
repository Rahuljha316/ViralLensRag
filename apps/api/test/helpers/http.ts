import type { Express } from 'express';
import type pg from 'pg';
import request, { type Response } from 'supertest';
import { expect } from 'vitest';
import { createApp } from '../../src/app.js';
import { DEFAULT_CHAT_CONFIG, type AppConfig } from '../../src/config/appConfig.js';
import { argon2Hasher, type PasswordHasher } from '../../src/modules/auth/passwords.js';
import { uniqueEmail } from './db.js';

export const APP_ORIGIN = 'http://localhost:3000';
export const PASSWORD = 'correct horse battery staple';

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    secureCookies: false,
    appOrigins: [APP_ORIGIN],
    trustProxy: 'loopback',
    sessionTtlHours: 24,
    loginRateLimitPer15Min: 1_000,
    signupRateLimitPerHour: 1_000,
    uploads: {
      maxFileBytes: 1024 * 1024,
      maxDocumentsPerUser: 50,
      maxStorageBytesPerUser: 10 * 1024 * 1024,
      uploadRateLimitPerHour: 1_000,
      transactionTimeoutMs: 60_000,
    },
    chat: { ...DEFAULT_CHAT_CONFIG, rateLimitPerHour: 1_000 },
    ...overrides,
  };
}

export function makeApp(
  pool: pg.Pool,
  overrides: Partial<AppConfig> = {},
  hasher: PasswordHasher = argon2Hasher,
): Express {
  return createApp({ pool, config: testConfig(overrides), hasher }).app;
}

export interface ParsedCookie {
  name: string;
  value: string;
  attributes: Record<string, string | true>;
}

export function parseSetCookies(res: Response): ParsedCookie[] {
  const header = res.headers['set-cookie'] as unknown as string[] | string | undefined;
  const list = header === undefined ? [] : Array.isArray(header) ? header : [header];
  return list.map((line) => {
    const [pair = '', ...attrs] = line.split(';').map((s) => s.trim());
    const eq = pair.indexOf('=');
    const attributes: Record<string, string | true> = {};
    for (const a of attrs) {
      const i = a.indexOf('=');
      if (i === -1) attributes[a.toLowerCase()] = true;
      else attributes[a.slice(0, i).toLowerCase()] = a.slice(i + 1);
    }
    return { name: pair.slice(0, eq), value: decodeURIComponent(pair.slice(eq + 1)), attributes };
  });
}

export function sessionCookieFrom(res: Response, name = 'session'): ParsedCookie | undefined {
  return parseSetCookies(res).find((c) => c.name === name);
}

/** A signed-in test user: the `Cookie` header value to send, plus identifiers. */
export interface TestUser {
  id: string;
  email: string;
  cookie: string;
  token: string;
}

export async function signup(
  app: Express,
  email = uniqueEmail(),
  password = PASSWORD,
): Promise<TestUser> {
  const res = await request(app)
    .post('/api/auth/signup')
    .set('Origin', APP_ORIGIN)
    .send({ email, password });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const cookie = sessionCookieFrom(res);
  if (!cookie) throw new Error('signup set no session cookie');
  const body = res.body as { user: { id: string } };
  return { id: body.user.id, email, cookie: `session=${cookie.value}`, token: cookie.value };
}
