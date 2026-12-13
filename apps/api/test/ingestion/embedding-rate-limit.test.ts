// Shared embedding rate limiter (migration 0009): the database function the API and the worker
// both reserve through, so one Voyage key's per-minute budget is respected across processes.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PgEmbeddingRateLimiter,
  limitsFor,
  type EmbeddingRateLimits,
} from '../../src/providers/embedding/rateLimit.js';
import { PERMISSION_DENIED, expectSqlState, runtimePool } from '../helpers/db.js';

const pool = runtimePool();
afterAll(() => pool.end());

/** A provider name of its own per test, so tests never share a window. */
const provider = () => `t-${randomUUID().slice(0, 8)}`;

const limiter = (limits: EmbeddingRateLimits, windowMs = 60_000) =>
  new PgEmbeddingRateLimiter(pool, provider(), limits, windowMs);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('shared embedding rate limiter (database)', () => {
  it('grants at most RPM requests per window, then says how long to wait', async () => {
    const l = limiter({ rpm: 3, tpm: 1_000_000 });
    for (let i = 0; i < 3; i++) {
      expect((await l.reserve(10, 'query')).id).not.toBeNull();
    }
    const denied = await l.reserve(10, 'query');
    expect(denied.id).toBeNull();
    expect(denied.waitMs).toBeGreaterThan(55_000);
    expect(denied.waitMs).toBeLessThanOrEqual(60_000);
  });

  it('grants at most TPM tokens per window', async () => {
    const l = limiter({ rpm: 100, tpm: 10_000 });
    expect((await l.reserve(6000, 'query')).id).not.toBeNull();
    expect((await l.reserve(4000, 'query')).id).not.toBeNull();
    expect((await l.reserve(1, 'query')).id).toBeNull();
  });

  it('recovers once the window has passed', async () => {
    const l = limiter({ rpm: 1, tpm: 1_000_000 }, 400);
    expect((await l.reserve(10, 'query')).id).not.toBeNull();
    const denied = await l.reserve(10, 'query');
    expect(denied.id).toBeNull();
    await pause(denied.waitMs + 50);
    expect((await l.reserve(10, 'query')).id).not.toBeNull();
  });

  it('waits only until enough tokens have left the window', async () => {
    const l = limiter({ rpm: 100, tpm: 1000 }, 2000);
    expect((await l.reserve(600, 'query')).id).not.toBeNull();
    await pause(1000);
    expect((await l.reserve(300, 'query')).id).not.toBeNull();
    // 900 used: 200 more needs only the first reservation (about 1 s left) to expire, not the
    // second (about 2 s left).
    const denied = await l.reserve(200, 'query');
    expect(denied.id).toBeNull();
    expect(denied.waitMs).toBeLessThan(1500);
  });

  it('settling with the reported usage frees the over-estimated tokens', async () => {
    const l = limiter({ rpm: 100, tpm: 10_000 });
    const first = await l.reserve(9000, 'query');
    expect(first.id).not.toBeNull();
    expect((await l.reserve(5000, 'query')).id).toBeNull();
    await l.settle(first.id as string, 4000);
    expect((await l.reserve(5000, 'query')).id).not.toBeNull();
  });

  it('a 429 block holds every caller back, and is never shortened', async () => {
    const l = limiter({ rpm: 100, tpm: 1_000_000 });
    await l.block(30_000);
    await l.block(1_000);
    const denied = await l.reserve(1, 'query');
    expect(denied.id).toBeNull();
    expect(denied.waitMs).toBeGreaterThan(29_000);
  });

  it('a block expires', async () => {
    const l = limiter({ rpm: 100, tpm: 1_000_000 });
    await l.block(200);
    expect((await l.reserve(1, 'query')).id).toBeNull();
    await pause(260);
    expect((await l.reserve(1, 'query')).id).not.toBeNull();
  });

  it('a request larger than the whole token budget is granted once the window is empty', async () => {
    const l = limiter({ rpm: 10, tpm: 1000 });
    expect((await l.reserve(5000, 'query')).id).not.toBeNull();
    expect((await l.reserve(1, 'query')).id).toBeNull();
  });

  it('concurrent callers (API and worker) never exceed the limit together', async () => {
    const name = provider();
    // Separate limiter objects, as in separate processes: the database is the only shared state.
    const api = new PgEmbeddingRateLimiter(pool, name, { rpm: 3, tpm: 1_000_000 });
    const worker = new PgEmbeddingRateLimiter(pool, name, { rpm: 3, tpm: 1_000_000 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? api : worker).reserve(10, 'query')),
    );
    expect(results.filter((r) => r.id !== null)).toHaveLength(3);
  });

  it('documents leave one request and 1,000 tokens of the window for queries', async () => {
    const limits = { rpm: 3, tpm: 9000 };
    expect(limitsFor(limits, 'document')).toEqual({ rpm: 2, tpm: 8000 });
    expect(limitsFor(limits, 'query')).toEqual(limits);
    // With a single request per minute there is nothing to set aside.
    expect(limitsFor({ rpm: 1, tpm: 1500 }, 'document')).toEqual({ rpm: 1, tpm: 1500 });

    const l = limiter(limits);
    expect((await l.reserve(100, 'document')).id).not.toBeNull();
    expect((await l.reserve(100, 'document')).id).not.toBeNull();
    // The document share (2 per minute) is used up, but a question still gets through.
    expect((await l.reserve(100, 'document')).id).toBeNull();
    expect((await l.reserve(20, 'query')).id).not.toBeNull();
    expect((await l.reserve(20, 'query')).id).toBeNull();
  });

  it('rejects invalid limits', async () => {
    await expectSqlState(
      pool.query('SELECT * FROM maint_embedding_rate_reserve($1, 0, 10, 1, 1000)', [provider()]),
      '22023',
    );
  });

  it('the runtime role cannot read or change the limiter tables directly', async () => {
    await expectSqlState(pool.query('SELECT * FROM embedding_rate_usage'), PERMISSION_DENIED);
    await expectSqlState(
      pool.query(`UPDATE embedding_rate_limits SET blocked_until = '-infinity'`),
      PERMISSION_DENIED,
    );
  });
});
