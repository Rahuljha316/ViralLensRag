// M1: API-level isolation. The authenticated user comes only from the session; requireAuth's
// withUser runs every query under RLS as that user, and the context never leaks between requests.
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger.js';
import { withUser } from '../../src/db/withUser.js';
import { errorHandler } from '../../src/http/errorHandler.js';
import { getAuth, requireAuth } from '../../src/modules/auth/middleware.js';
import { runtimePool, seedGraph, type SeededGraph } from '../helpers/db.js';
import { makeApp, signup, testConfig, type TestUser } from '../helpers/http.js';

// One connection: every request is served on the same pooled connection, so any context that
// survived a request would be visible to the next one.
const pool = runtimePool(1);
const app = makeApp(pool);
const config = testConfig();

/**
 * A probe router mounted the way future feature routers will be: behind requireAuth, reaching the
 * database only through req.auth.withUser.
 */
function probeApp(): Express {
  const probe = express();
  probe.use(cookieParser());
  probe.use(express.json());
  probe.get('/probe', requireAuth(pool, config), async (req, res) => {
    const auth = getAuth(req);
    const result = await auth.withUser(async ({ client }) => {
      const ctx = await client.query<{ u: string }>('SELECT app_current_user() AS u');
      const docs = await client.query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM documents ORDER BY id',
      );
      const users = await client.query<{ id: string }>('SELECT id FROM users');
      return { ctx: ctx.rows[0]?.u, docs: docs.rows, users: users.rows.map((r) => r.id) };
    });
    res.json({ authUserId: auth.userId, ...result });
  });
  probe.get('/probe/doc/:id', requireAuth(pool, config), async (req, res) => {
    const rows = await getAuth(req).withUser(async ({ client }) => {
      return (
        await client.query<{ id: string }>('SELECT id FROM documents WHERE id = $1', [
          req.params.id,
        ])
      ).rows;
    });
    if (rows.length === 0) res.status(404).json({ error: { code: 'not_found' } });
    else res.json(rows[0]);
  });
  probe.post('/probe/fail', requireAuth(pool, config), async (req) => {
    await getAuth(req).withUser(async ({ client }) => {
      await client.query("UPDATE documents SET title = 'tampered'");
      throw new Error('handler failed mid-transaction');
    });
  });
  probe.use(errorHandler(createLogger('silent')));
  return probe;
}

const probe = probeApp();
let a: TestUser;
let b: TestUser;
let aGraph: SeededGraph;
let bGraph: SeededGraph;

interface ProbeBody {
  authUserId: string;
  ctx: string;
  docs: { id: string; user_id: string }[];
  users: string[];
}

beforeAll(async () => {
  a = await signup(app);
  b = await signup(app);
  aGraph = await seedGraph(pool, a.id);
  bGraph = await seedGraph(pool, b.id);
});
afterAll(() => pool.end());

describe('requireAuth + withUser', () => {
  it('each user sees only their own rows, in their own context', async () => {
    for (const [user, graph] of [
      [a, aGraph],
      [b, bGraph],
    ] as const) {
      const res = await request(probe).get('/probe').set('Cookie', user.cookie);
      expect(res.status).toBe(200);
      const body = res.body as ProbeBody;
      expect(body.authUserId).toBe(user.id);
      expect(body.ctx).toBe(user.id);
      expect(body.docs).toEqual([{ id: graph.documentId, user_id: user.id }]);
      expect(body.users).toEqual([user.id]);
    }
  });

  it("another user's resource id behaves as not found", async () => {
    const own = await request(probe).get(`/probe/doc/${aGraph.documentId}`).set('Cookie', a.cookie);
    expect(own.status).toBe(200);
    const other = await request(probe)
      .get(`/probe/doc/${bGraph.documentId}`)
      .set('Cookie', a.cookie);
    expect(other.status).toBe(404);
  });

  it('no request field can choose the user: headers, query and cookies are ignored', async () => {
    const forged = await request(probe)
      .get(`/probe?userId=${b.id}&user_id=${b.id}`)
      .set('Cookie', `${a.cookie}; user_id=${b.id}; userId=${b.id}`)
      .set('X-User-Id', b.id)
      .set('X-Forwarded-User', b.id);
    expect(forged.status).toBe(200);
    expect((forged.body as ProbeBody).ctx).toBe(a.id);

    const anonymous = await request(probe)
      .get(`/probe?userId=${b.id}`)
      .set('X-User-Id', b.id)
      .set('Cookie', `user_id=${b.id}`);
    expect(anonymous.status).toBe(401);

    // A user id in place of a token is not a token.
    const idAsToken = await request(probe).get('/probe').set('Cookie', `session=${b.id}`);
    expect(idAsToken.status).toBe(401);
  });

  it('/api/auth/me returns the session owner even with forged identity fields', async () => {
    const res = await request(app)
      .get(`/api/auth/me?userId=${b.id}`)
      .set('Cookie', a.cookie)
      .set('X-User-Id', b.id);
    expect((res.body as { user: { id: string; email: string } }).user).toMatchObject({
      id: a.id,
      email: a.email,
    });
  });

  it('interleaved concurrent requests on one connection never mix users', async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => {
        const user = i % 2 === 0 ? a : b;
        return request(probe)
          .get('/probe')
          .set('Cookie', user.cookie)
          .then((res) => ({ user, body: res.body as ProbeBody, status: res.status }));
      }),
    );
    for (const { user, body, status } of results) {
      expect(status).toBe(200);
      expect(body.ctx).toBe(user.id);
      expect(body.docs.every((d) => d.user_id === user.id)).toBe(true);
      expect(body.users).toEqual([user.id]);
    }
  });

  it('a failing handler rolls back and leaves no context on the connection', async () => {
    const res = await request(probe).post('/probe/fail').set('Cookie', a.cookie);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'internal_error', message: 'Something went wrong.' },
    });

    const after = await pool.query<{ u: string | null }>('SELECT app_current_user() AS u');
    expect(after.rows[0]?.u).toBeNull();
    expect((await pool.query('SELECT id FROM documents')).rows).toEqual([]);

    // The UPDATE inside the failed handler was rolled back.
    const title = await withUser(pool, a.id, async ({ client }) => {
      return (await client.query<{ title: string }>('SELECT title FROM documents')).rows[0]?.title;
    });
    expect(title).toBe('Policy handbook');
  });

  it('after any number of requests the pooled connection holds no user context', async () => {
    await request(probe).get('/probe').set('Cookie', a.cookie);
    await request(app).get('/api/auth/me').set('Cookie', b.cookie);
    const { rows } = await pool.query<{ setting: string | null; u: string | null }>(
      "SELECT current_setting('app.user_id', true) AS setting, app_current_user() AS u",
    );
    expect(rows[0]?.u).toBeNull();
    expect(rows[0]?.setting === null || rows[0]?.setting === '').toBe(true);
  });

  it("logging out one user does not affect another user's session", async () => {
    const c = await signup(app);
    await request(app)
      .post('/api/auth/logout')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', c.cookie);
    expect((await request(probe).get('/probe').set('Cookie', c.cookie)).status).toBe(401);
    expect((await request(probe).get('/probe').set('Cookie', a.cookie)).status).toBe(200);
  });
});
