// M1: CSRF origin check, rate limits, constant-work login, production cookies, token parsing.
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { argon2Hasher, type PasswordHasher } from '../../src/modules/auth/passwords.js';
import { hashCookieValue, newSessionToken } from '../../src/modules/auth/tokens.js';
import { runtimePool, uniqueEmail } from '../helpers/db.js';
import { APP_ORIGIN, PASSWORD, makeApp, sessionCookieFrom, signup } from '../helpers/http.js';

const pool = runtimePool();
afterAll(() => pool.end());

describe('Origin check on state-changing requests', () => {
  const app = makeApp(pool);
  const body = { email: uniqueEmail(), password: PASSWORD };

  it('rejects a foreign Origin with 403 before doing any work', async () => {
    for (const origin of ['https://evil.example', 'http://localhost:3001', 'null']) {
      const res = await request(app).post('/api/auth/signup').set('Origin', origin).send(body);
      expect(res.status).toBe(403);
      expect((res.body as { error: { code: string } }).error.code).toBe('forbidden_origin');
    }
    // Nothing was created by the rejected requests.
    const { rows } = await pool.query('SELECT * FROM auth_get_credentials($1)', [body.email]);
    expect(rows).toEqual([]);
  });

  it('rejects a cross-site fetch without Origin', async () => {
    const res = await request(app).post('/api/auth/logout').set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(403);
  });

  it('protects logout too (no forced sign-out from another site)', async () => {
    const user = await signup(app);
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Origin', 'https://evil.example')
      .set('Cookie', user.cookie);
    expect(res.status).toBe(403);
    expect((await request(app).get('/api/auth/me').set('Cookie', user.cookie)).status).toBe(200);
  });

  it('allows the app origin, same-origin fetches, and non-browser clients', async () => {
    expect((await request(app).post('/api/auth/logout').set('Origin', APP_ORIGIN)).status).toBe(
      204,
    );
    expect(
      (await request(app).post('/api/auth/logout').set('Sec-Fetch-Site', 'same-origin')).status,
    ).toBe(204);
    expect((await request(app).post('/api/auth/logout')).status).toBe(204);
  });

  it('does not apply to safe methods', async () => {
    const res = await request(app).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
  });
});

describe('rate limits', () => {
  it('limits failed logins per client IP; successful logins do not count', async () => {
    const app = makeApp(pool, { loginRateLimitPer15Min: 3 });
    const user = await signup(app);
    const attempt = (password: string, ip = '203.0.113.7') =>
      request(app)
        .post('/api/auth/login')
        .set('Origin', APP_ORIGIN)
        .set('X-Forwarded-For', ip)
        .send({ email: user.email, password });

    for (let i = 0; i < 5; i++) expect((await attempt(PASSWORD)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await attempt('wrong password')).status).toBe(401);

    const limited = await attempt(PASSWORD);
    expect(limited.status).toBe(429);
    expect((limited.body as { error: { code: string } }).error.code).toBe('rate_limited');
    expect(limited.headers.ratelimit).toBeDefined();

    // Behind the web app's proxy (trusted loopback), each client IP has its own budget.
    expect((await attempt(PASSWORD, '198.51.100.9')).status).toBe(200);
  });

  it('limits signups per client IP', async () => {
    const app = makeApp(pool, { signupRateLimitPerHour: 2 });
    const attempt = () =>
      request(app)
        .post('/api/auth/signup')
        .set('Origin', APP_ORIGIN)
        .send({ email: uniqueEmail(), password: PASSWORD });
    expect((await attempt()).status).toBe(201);
    expect((await attempt()).status).toBe(201);
    expect((await attempt()).status).toBe(429);
  });
});

describe('login does the same password work whether or not the email exists', () => {
  it('verifies against a dummy argon2id hash for an unknown email', async () => {
    const verified: string[] = [];
    const counting: PasswordHasher = {
      hash: (p) => argon2Hasher.hash(p),
      verify: async (stored, p) => {
        verified.push(stored);
        return argon2Hasher.verify(stored, p);
      },
    };
    const app = makeApp(pool, {}, counting);
    const user = await signup(app);
    verified.length = 0;

    const login = (email: string, password: string) =>
      request(app).post('/api/auth/login').set('Origin', APP_ORIGIN).send({ email, password });

    expect((await login(uniqueEmail('ghost'), PASSWORD)).status).toBe(401);
    expect((await login(user.email, 'wrong password')).status).toBe(401);
    expect((await login(user.email, PASSWORD)).status).toBe(200);

    expect(verified).toHaveLength(3);
    for (const h of verified) expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    // The unknown-email attempt used the dummy hash, not a real user's hash.
    expect(verified[0]).not.toBe(verified[1]);
  });
});

describe('production cookies', () => {
  it('use the __Host- prefix with Secure, HttpOnly, SameSite=Lax and Path=/', async () => {
    const app = makeApp(pool, { secureCookies: true });
    const res = await request(app)
      .post('/api/auth/signup')
      .set('Origin', APP_ORIGIN)
      .send({ email: uniqueEmail(), password: PASSWORD });
    expect(res.status).toBe(201);
    const cookie = sessionCookieFrom(res, '__Host-session');
    expect(cookie?.attributes).toMatchObject({
      secure: true,
      httponly: true,
      samesite: 'Lax',
      path: '/',
    });
    expect(cookie?.attributes.domain).toBeUndefined();

    // The non-prefixed name is not accepted when secure cookies are on.
    const plain = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `session=${cookie?.value ?? ''}`);
    expect(plain.status).toBe(401);
    const prefixed = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `__Host-session=${cookie?.value ?? ''}`);
    expect(prefixed.status).toBe(200);
  });
});

describe('session token format', () => {
  it('accepts only 43-character canonical base64url tokens', () => {
    const { cookieValue, hash } = newSessionToken();
    expect(cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hash).toHaveLength(32);
    expect(hashCookieValue(cookieValue)?.equals(hash)).toBe(true);

    for (const bad of [
      undefined,
      '',
      cookieValue.slice(1),
      `${cookieValue}A`,
      `${cookieValue.slice(0, 42)}+`,
      ['array'],
      // Non-canonical: 'B' sets one of the two unused low bits of the final character, so it
      // decodes to the same bytes as a canonical token but is a different string.
      `${cookieValue.slice(0, 42)}B`,
    ]) {
      expect(hashCookieValue(bad)).toBeUndefined();
    }
  });
});
