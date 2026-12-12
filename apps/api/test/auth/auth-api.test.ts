// M1: authentication API (signup, login, logout, me) and session management.
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createSession, resolveSession } from '../../src/modules/auth/repository.js';
import { hashCookieValue, newSessionToken } from '../../src/modules/auth/tokens.js';
import { runtimePool, uniqueEmail } from '../helpers/db.js';
import { APP_ORIGIN, PASSWORD, makeApp, sessionCookieFrom, signup } from '../helpers/http.js';

const pool = runtimePool();
afterAll(() => pool.end());
const app = makeApp(pool);

const post = (path: string) => request(app).post(path).set('Origin', APP_ORIGIN);
const me = (cookie?: string) => {
  const req = request(app).get('/api/auth/me');
  return cookie ? req.set('Cookie', cookie) : req;
};

describe('POST /api/auth/signup', () => {
  it('creates the user, starts a session and returns only public fields', async () => {
    const email = uniqueEmail('Signup');
    const res = await post('/api/auth/signup').send({ email, password: PASSWORD });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body as object)).toEqual(['user']);
    const user = (res.body as { user: Record<string, unknown> }).user;
    expect(Object.keys(user).sort()).toEqual(['createdAt', 'email', 'id']);
    expect(user.email).toBe(email);
    expect(JSON.stringify(res.body)).not.toMatch(/argon2|password/i);

    const cookie = sessionCookieFrom(res);
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie?.attributes).toMatchObject({ httponly: true, samesite: 'Lax', path: '/' });
    expect(cookie?.attributes['max-age']).toBe(String(24 * 3600));
    expect(cookie?.attributes.secure).toBeUndefined(); // not production

    const who = await me(`session=${cookie?.value ?? ''}`);
    expect(who.status).toBe(200);
    expect((who.body as { user: { id: string } }).user.id).toBe(user.id);
  });

  it('stores an argon2id hash, never the password', async () => {
    const email = uniqueEmail();
    await signup(app, email);
    const { rows } = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM auth_get_credentials($1)',
      [email],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(rows[0]?.password_hash).not.toContain(PASSWORD);
  });

  it('rejects a duplicate email, including a case variant, with 409', async () => {
    const email = uniqueEmail('dup');
    await signup(app, email);
    for (const variant of [email, email.toUpperCase(), `  ${email}  `]) {
      const res = await post('/api/auth/signup').send({ email: variant, password: PASSWORD });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: { code: 'email_taken', message: 'An account with this email already exists.' },
      });
      expect(sessionCookieFrom(res)).toBeUndefined();
    }
  });

  it.each([
    ['missing body', undefined],
    ['invalid email', { email: 'not-an-email', password: PASSWORD }],
    ['short password', { email: uniqueEmail(), password: 'short' }],
    ['overlong password', { email: uniqueEmail(), password: 'x'.repeat(129) }],
    ['unknown field', { email: uniqueEmail(), password: PASSWORD, userId: 'x' }],
    ['non-string password', { email: uniqueEmail(), password: 12345678 }],
  ])('rejects %s with 400 and does not echo values', async (_name, body) => {
    const res = await post('/api/auth/signup').send(body);
    expect(res.status).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe('validation_failed');
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    expect(sessionCookieFrom(res)).toBeUndefined();
  });

  it('rejects malformed JSON with 400 and an oversized body with 413', async () => {
    const bad = await post('/api/auth/signup')
      .set('Content-Type', 'application/json')
      .send('{"x":');
    expect(bad.status).toBe(400);
    expect((bad.body as { error: { code: string } }).error.code).toBe('bad_request');

    const big = await post('/api/auth/signup').send({
      email: 'a@b.c',
      password: 'x'.repeat(20_000),
    });
    expect(big.status).toBe(413);
  });
});

describe('POST /api/auth/login', () => {
  it('logs in with the right password (email case-insensitive) and issues a new token', async () => {
    const email = uniqueEmail('Login');
    const first = await signup(app, email);

    const res = await post('/api/auth/login').send({
      email: email.toUpperCase(),
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect((res.body as { user: { id: string } }).user.id).toBe(first.id);
    const cookie = sessionCookieFrom(res);
    expect(cookie?.value).toBeDefined();
    expect(cookie?.value).not.toBe(first.token);

    // Both sessions are independent: logging in elsewhere does not end the signup session.
    expect((await me(first.cookie)).status).toBe(200);
    expect((await me(`session=${cookie?.value ?? ''}`)).status).toBe(200);
  });

  it('rotates: logging in with an existing session cookie revokes that session', async () => {
    const user = await signup(app);
    const res = await post('/api/auth/login')
      .set('Cookie', user.cookie)
      .send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect((await me(user.cookie)).status).toBe(401);
    expect((await me(`session=${sessionCookieFrom(res)?.value ?? ''}`)).status).toBe(200);
  });

  it('gives the same 401 for a wrong password and an unknown email', async () => {
    const user = await signup(app);
    const wrong = await post('/api/auth/login').send({
      email: user.email,
      password: 'wrong password',
    });
    const unknown = await post('/api/auth/login').send({
      email: uniqueEmail('nobody'),
      password: PASSWORD,
    });
    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        error: { code: 'invalid_credentials', message: 'Invalid email or password.' },
      });
      expect(sessionCookieFrom(res)).toBeUndefined();
    }
  });

  it('treats SQL wildcards in the email as literal characters', async () => {
    await signup(app);
    for (const email of ['%@example.test', '_@example.test', "' OR '1'='1@x.io"]) {
      const res = await post('/api/auth/login').send({ email, password: PASSWORD });
      expect([400, 401]).toContain(res.status);
    }
  });
});

describe('GET /api/auth/me and the session cookie', () => {
  it('401 without a cookie, with a malformed cookie, or with an unknown token', async () => {
    for (const cookie of [undefined, 'session=abc', `session=${newSessionToken().cookieValue}`]) {
      const res = await me(cookie);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        error: { code: 'unauthenticated', message: 'Authentication required.' },
      });
    }
  });

  it('clears a cookie that does not resolve to a session', async () => {
    const res = await me(`session=${newSessionToken().cookieValue}`);
    const cleared = sessionCookieFrom(res);
    expect(cleared?.value).toBe('');
    expect(cleared?.attributes.expires).toMatch(/1970/);
  });

  it('refreshes the cookie lifetime on each authenticated request (sliding session)', async () => {
    const user = await signup(app);
    const res = await me(user.cookie);
    expect(res.status).toBe(200);
    const cookie = sessionCookieFrom(res);
    expect(cookie?.value).toBe(user.token);
    expect(cookie?.attributes['max-age']).toBe(String(24 * 3600));
  });

  it('rejects an expired session and removes it', async () => {
    const user = await signup(app);
    const token = newSessionToken();
    await pool.query("SELECT auth_create_session($1, $2, now() + interval '1 second')", [
      token.hash,
      user.id,
    ]);
    expect((await me(`session=${token.cookieValue}`)).status).toBe(200);
    // The request above slid the expiry to 24 h; shorten it again by recreating the session.
    await pool.query('SELECT auth_delete_session($1)', [token.hash]);
    await pool.query("SELECT auth_create_session($1, $2, now() + interval '1 second')", [
      token.hash,
      user.id,
    ]);
    await sleep(1_300);
    expect((await me(`session=${token.cookieValue}`)).status).toBe(401);
    expect(await resolveSession(pool, token.hash, 1)).toBeUndefined();
  });

  it('stores only the SHA-256 of the token', async () => {
    const user = await signup(app);
    const hash = hashCookieValue(user.token);
    expect(hash).toBeDefined();
    expect(await resolveSession(pool, hash ?? Buffer.alloc(0), 1)).toBe(user.id);
    // The raw token bytes are not a key in the sessions table.
    const raw = Buffer.from(user.token, 'base64url');
    expect(await resolveSession(pool, raw, 1)).toBeUndefined();
  });

  it('a session created directly for a user resolves to that user only', async () => {
    const a = await signup(app);
    const token = newSessionToken();
    await createSession(pool, token.hash, a.id, 1);
    const res = await me(`session=${token.cookieValue}`);
    expect((res.body as { user: { id: string } }).user.id).toBe(a.id);
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the session server-side and clears the cookie', async () => {
    const user = await signup(app);
    const res = await post('/api/auth/logout').set('Cookie', user.cookie);
    expect(res.status).toBe(204);
    expect(sessionCookieFrom(res)?.value).toBe('');
    // Replaying the old cookie does not work: the session is gone, not just the cookie.
    expect((await me(user.cookie)).status).toBe(401);
  });

  it('is idempotent and needs no session', async () => {
    expect((await post('/api/auth/logout')).status).toBe(204);
    expect((await post('/api/auth/logout').set('Cookie', 'session=garbage')).status).toBe(204);
  });
});

describe('misc', () => {
  it('unknown routes return a JSON 404', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe('not_found');
  });

  it('sets security headers and no-store', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
