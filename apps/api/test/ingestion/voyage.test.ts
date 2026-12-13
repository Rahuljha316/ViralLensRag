// M3 / V10: Voyage embedding adapter against a mocked HTTP layer (no network, no key needed).
import { describe, expect, it } from 'vitest';
import {
  parseRetryAfter,
  type EmbeddingPriority,
  type EmbeddingRateLimiter,
  type RateReservation,
} from '../../src/providers/embedding/rateLimit.js';
import { EmbeddingError } from '../../src/providers/embedding/types.js';
import {
  DEFAULT_MAX_BATCH_TOKENS,
  VoyageEmbeddingProvider,
  estimateTokens,
  type VoyageOptions,
} from '../../src/providers/embedding/voyage.js';

interface Call {
  url: string;
  headers: Record<string, string>;
  body: {
    input: string[];
    model: string;
    input_type: string;
    output_dimension: number;
    output_dtype: string;
    truncation: boolean;
  };
}

const vec = (seed: number, dims = 1024) =>
  Array.from({ length: dims }, (_, i) => ((seed + i) % 7) / 7);

function okResponse(inputs: string[], opts: { reverse?: boolean; dims?: number } = {}): Response {
  const data = inputs.map((_, index) => ({
    object: 'embedding',
    embedding: vec(index, opts.dims),
    index,
  }));
  if (opts.reverse) data.reverse();
  return Response.json({ object: 'list', data, model: 'voyage-4', usage: { total_tokens: 10 } });
}

function provider(
  respond: (call: Call, n: number) => Response | Promise<Response>,
  extra: Partial<VoyageOptions> = {},
) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: url as string,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(init?.body as string) as Call['body'],
    };
    calls.push(call);
    return respond(call, calls.length);
  }) as typeof fetch;
  const p = new VoyageEmbeddingProvider({
    apiKey: 'test-key',
    model: 'voyage-4',
    dimensions: 1024,
    fetch: fetchFn,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
    ...extra,
  });
  return { p, calls, sleeps };
}

describe('Voyage embeddings adapter', () => {
  it('sends the documented request shape', async () => {
    const { p, calls } = provider((c) => okResponse(c.body.input));
    const out = await p.embedDocuments(['alpha', 'beta']);
    expect(out).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.voyageai.com/v1/embeddings');
    expect(calls[0]?.headers.authorization).toBe('Bearer test-key');
    expect(calls[0]?.body).toEqual({
      input: ['alpha', 'beta'],
      model: 'voyage-4',
      input_type: 'document',
      output_dimension: 1024,
      output_dtype: 'float',
      truncation: true,
    });
  });

  it('orders vectors by the response index, not the array order', async () => {
    const { p } = provider((c) => okResponse(c.body.input, { reverse: true }));
    const out = await p.embedDocuments(['a', 'b', 'c']);
    expect(out[0]?.[0]).toBe(vec(0)[0]);
    expect(out[2]?.[0]).toBe(vec(2)[0]);
  });

  it('batches by input count and by estimated tokens, preserving order', async () => {
    const { p, calls } = provider((c) => okResponse(c.body.input), {
      maxBatchInputs: 3,
      maxBatchTokens: 100,
    });
    const texts = ['a', 'b', 'c', 'd', 'x'.repeat(300), 'e'];
    const out = await p.embedDocuments(texts);
    expect(out).toHaveLength(6);
    expect(calls.map((c) => c.body.input.length)).toEqual([3, 1, 1, 1]);
    expect(calls.flatMap((c) => c.body.input)).toEqual(texts);
  });

  it('caps a batch at the provider maximum of 1,000 inputs', () => {
    const { p } = provider((c) => okResponse(c.body.input), { maxBatchInputs: 5000 });
    expect(p.batches(Array.from({ length: 2500 }, () => 'a')).map((b) => b.length)).toEqual([
      1000, 1000, 500,
    ]);
  });

  it.each([500, 503, 401, 408])('retries HTTP %i with backoff, then succeeds', async (status) => {
    const { p, calls, sleeps } = provider((c, n) =>
      n < 3 ? new Response('busy', { status }) : okResponse(c.body.input),
    );
    await expect(p.embedDocuments(['a'])).resolves.toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([750, 1500]);
  });

  it('honours Retry-After in seconds (plus up to 250 ms of jitter)', async () => {
    const { p, sleeps } = provider((c, n) =>
      n === 1
        ? new Response('', { status: 429, headers: { 'retry-after': '7' } })
        : okResponse(c.body.input),
    );
    await p.embedDocuments(['a']);
    expect(sleeps).toEqual([7125]);
  });

  it('gives up after maxAttempts with a transient error (the job queue retries later)', async () => {
    const { p, calls } = provider(() => new Response('', { status: 503 }), { maxAttempts: 3 });
    const err = await p.embedDocuments(['a']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err).toMatchObject({ transient: true, status: 503 });
    expect(calls).toHaveLength(3);
  });

  it.each([400, 413, 422])(
    'HTTP %i is a non-transient rejection and is not retried',
    async (status) => {
      const { p, calls } = provider(
        () => new Response('{"detail":"bad input: SECRET TEXT"}', { status }),
      );
      const err = (await p
        .embedDocuments(['SECRET TEXT'])
        .catch((e: unknown) => e)) as EmbeddingError;
      expect(err).toMatchObject({ transient: false, status });
      expect(calls).toHaveLength(1);
      // Neither the input nor the provider's error body reaches the error message.
      expect(err.message).not.toContain('SECRET');
    },
  );

  it('network errors are transient and do not carry the request', async () => {
    const { p } = provider(
      () => {
        throw new TypeError('fetch failed: SECRET TEXT');
      },
      { maxAttempts: 2 },
    );
    const err = (await p
      .embedDocuments(['SECRET TEXT'])
      .catch((e: unknown) => e)) as EmbeddingError;
    expect(err).toMatchObject({ transient: true, message: 'embedding request failed' });
    expect(err.cause).toBeUndefined();
  });

  it.each([
    ['wrong dimension', (c: Call) => okResponse(c.body.input, { dims: 512 })],
    ['missing item', () => Response.json({ data: [] })],
    ['not JSON', () => new Response('<html>', { status: 200 })],
    ['bad shape', () => Response.json({ embeddings: [] })],
    [
      'duplicate index',
      () =>
        Response.json({
          data: [
            { embedding: vec(0), index: 0 },
            { embedding: vec(1), index: 0 },
          ],
        }),
    ],
    [
      'non-finite values',
      () => Response.json({ data: [{ embedding: [...vec(0).slice(1), null], index: 0 }] }),
    ],
  ])('rejects a malformed response (%s) as transient', async (_name, respond) => {
    const { p } = provider(respond, { maxAttempts: 1 });
    await expect(
      p.embedDocuments(['a', 'b'].slice(0, _name === 'duplicate index' ? 2 : 1)),
    ).rejects.toMatchObject({
      transient: true,
    });
  });

  it('an abort stops retries and rejects with the abort reason', async () => {
    const controller = new AbortController();
    const { p } = provider(() => {
      controller.abort(new Error('claim lost'));
      return new Response('', { status: 503 });
    });
    await expect(p.embedDocuments(['a'], { signal: controller.signal })).rejects.toThrow(
      'claim lost',
    );
  });
});

describe('Voyage query embeddings (M4)', () => {
  it('embeds a query with input_type "query" in the same model and dimensions', async () => {
    const { p, calls } = provider((c) => okResponse(c.body.input));
    const v = await p.embedQuery('what is the refund window?');
    expect(v).toHaveLength(1024);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({
      input: ['what is the refund window?'],
      model: 'voyage-4',
      input_type: 'query',
      output_dimension: 1024,
    });
    // Documents keep input_type "document".
    await p.embedDocuments(['x']);
    expect(calls[1]?.body.input_type).toBe('document');
  });

  it('retries transient failures and reports rejections without the body', async () => {
    const { p, calls } = provider((c, n) =>
      n === 1 ? new Response('busy', { status: 503 }) : okResponse(c.body.input),
    );
    await expect(p.embedQuery('q')).resolves.toHaveLength(1024);
    expect(calls).toHaveLength(2);

    const rejected = provider(() => new Response('secret query echoed', { status: 400 }));
    const err = await rejected.p.embedQuery('secret query').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect((err as EmbeddingError).transient).toBe(false);
    expect((err as Error).message).not.toContain('secret');
  });
});

// ---------------------------------------------------------------------------------------------
// Free-tier rate limits (Voyage usage tier 0: 3 requests and 10K tokens per minute).
// ---------------------------------------------------------------------------------------------

/** A scripted limiter: `waits` are returned (one per reserve call) before a slot is granted. */
class FakeLimiter implements EmbeddingRateLimiter {
  reserves: { tokens: number; priority: EmbeddingPriority }[] = [];
  settled: { id: string; tokens: number }[] = [];
  blocks: number[] = [];
  private next = 0;
  constructor(private readonly waits: number[] = []) {}
  reserve(tokens: number, priority: EmbeddingPriority): Promise<RateReservation> {
    this.reserves.push({ tokens, priority });
    const wait = this.waits.shift();
    return Promise.resolve(
      wait !== undefined ? { id: null, waitMs: wait } : { id: String(++this.next), waitMs: 0 },
    );
  }
  settle(id: string, tokens: number): Promise<void> {
    this.settled.push({ id, tokens });
    return Promise.resolve();
  }
  block(ms: number): Promise<void> {
    this.blocks.push(ms);
    return Promise.resolve();
  }
}

/** A provider on a fake clock: sleeping advances time instantly. */
function clocked(respond: (call: Call, n: number) => Response, extra: Partial<VoyageOptions> = {}) {
  let t = 1_000_000;
  const sleeps: number[] = [];
  const calls: Call[] = [];
  const p = new VoyageEmbeddingProvider({
    apiKey: 'test-key',
    model: 'voyage-4',
    dimensions: 1024,
    fetch: (_url, init) => {
      const call = { body: JSON.parse(init?.body as string) as Call['body'] } as Call;
      calls.push(call);
      return Promise.resolve(respond(call, calls.length));
    },
    sleep: (ms) => {
      sleeps.push(ms);
      t += ms;
      return Promise.resolve();
    },
    now: () => t,
    random: () => 0.5,
    ...extra,
  });
  return { p, calls, sleeps, elapsed: () => t - 1_000_000 };
}

const rateLimited = (headers: Record<string, string> = {}) =>
  new Response('', { status: 429, headers });

describe('Voyage rate limits: batching', () => {
  it('keeps every request within the default batch token budget (6,000 estimated)', () => {
    const { p } = provider((c) => okResponse(c.body.input));
    // ~450-token chunks with their title prefix: about 1,500 characters each.
    const texts = Array.from({ length: 200 }, (_, i) => `chunk ${i} `.padEnd(1500, 'x'));
    const batches = p.batches(texts);
    for (const b of batches) {
      expect(b.reduce((n, t) => n + estimateTokens(t), 0)).toBeLessThanOrEqual(
        DEFAULT_MAX_BATCH_TOKENS,
      );
    }
    expect(batches.flat()).toEqual(texts);
    // 500 estimated tokens per chunk: 12 per request.
    expect(batches[0]).toHaveLength(12);
  });
});

describe('Voyage rate limits: HTTP 429', () => {
  it('reads Retry-After given as an HTTP date', async () => {
    const { p, sleeps } = clocked((c, n) =>
      n === 1
        ? rateLimited({ 'retry-after': new Date(1_000_000 + 30_000).toUTCString() })
        : okResponse(c.body.input),
    );
    await p.embedDocuments(['a']);
    // The fake clock starts mid-second; the date has whole-second precision.
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(29_000);
    expect(sleeps[0]).toBeLessThanOrEqual(30_125);
  });

  it('backs off exponentially with jitter when Retry-After is absent', async () => {
    const { p, sleeps } = clocked((c, n) => (n <= 4 ? rateLimited() : okResponse(c.body.input)));
    await p.embedDocuments(['a']);
    // random() = 0.5: 3/4 of 1s, 2s, 4s, 8s, plus 125 ms of slot jitter.
    expect(sleeps).toEqual([875, 1625, 3125, 6125]);
  });

  it('caps the backoff at 60 seconds', async () => {
    const { p, sleeps } = clocked((c, n) => (n <= 9 ? rateLimited() : okResponse(c.body.input)), {
      maxRateLimitWaitMs: 60 * 60_000,
    });
    await p.embedDocuments(['a']);
    expect(Math.max(...sleeps)).toBe(45_125);
  });

  it('rate-limit waits do not use up the attempts meant for other failures', async () => {
    const { p, calls } = clocked((c, n) => (n <= 6 ? rateLimited() : okResponse(c.body.input)), {
      maxAttempts: 2,
    });
    await expect(p.embedDocuments(['a'])).resolves.toHaveLength(1);
    expect(calls).toHaveLength(7);
  });

  it('recovers once the provider window resets (Retry-After: 60, then success)', async () => {
    const limiter = new FakeLimiter();
    const { p, calls, elapsed } = clocked(
      (c, n) => (n === 1 ? rateLimited({ 'retry-after': '60' }) : okResponse(c.body.input)),
      { rateLimiter: limiter },
    );
    await expect(p.embedDocuments(['a'])).resolves.toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(elapsed()).toBeGreaterThanOrEqual(60_000);
    // Every other caller of the key is held back for the same time.
    expect(limiter.blocks).toEqual([60_000]);
  });

  it('documents fail with a transient rate_limited error once the 429 wait budget is spent', async () => {
    const { p, elapsed } = clocked(() => rateLimited({ 'retry-after': '60' }), {
      maxRateLimitWaitMs: 150_000,
    });
    const err = (await p.embedDocuments(['a']).catch((e: unknown) => e)) as EmbeddingError;
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err).toMatchObject({ transient: true, status: 429, category: 'rate_limited' });
    expect(err.provider).toBe('voyage');
    // Two 60 s waits fit in 150 s; a third would not, so it fails without sleeping again.
    expect(elapsed()).toBeLessThan(150_000);
  });

  it('a query fails fast when Retry-After is beyond its wait budget', async () => {
    const { p, sleeps } = clocked(() => rateLimited({ 'retry-after': '60' }), {
      queryMaxWaitMs: 20_000,
    });
    await expect(p.embedQuery('q')).rejects.toMatchObject({ category: 'rate_limited' });
    expect(sleeps).toEqual([]);
  });
});

describe('Voyage rate limits: shared limiter', () => {
  it('reserves estimated tokens, waits for a slot, and settles with the reported usage', async () => {
    const limiter = new FakeLimiter([20_000, 5_000]);
    const { p, sleeps, calls } = clocked((c) => okResponse(c.body.input), {
      rateLimiter: limiter,
    });
    await p.embedDocuments(['x'.repeat(30)]);
    expect(limiter.reserves).toEqual([
      { tokens: 10, priority: 'document' },
      { tokens: 10, priority: 'document' },
      { tokens: 10, priority: 'document' },
    ]);
    expect(sleeps).toEqual([20_125, 5_125]);
    expect(calls).toHaveLength(1);
    // okResponse reports usage.total_tokens = 10.
    expect(limiter.settled).toEqual([{ id: '1', tokens: 10 }]);
  });

  it('reserves one slot per batch, in order', async () => {
    const limiter = new FakeLimiter();
    const { p, calls } = clocked((c) => okResponse(c.body.input), {
      rateLimiter: limiter,
      maxBatchTokens: 100,
    });
    await p.embedDocuments(['x'.repeat(240), 'y'.repeat(240), 'z'.repeat(240)]);
    expect(calls).toHaveLength(3);
    expect(limiter.reserves.map((r) => r.tokens)).toEqual([80, 80, 80]);
  });

  it('queries reserve with query priority', async () => {
    const limiter = new FakeLimiter();
    const { p } = clocked((c) => okResponse(c.body.input), { rateLimiter: limiter });
    await p.embedQuery('refund window');
    expect(limiter.reserves).toEqual([{ tokens: 5, priority: 'query' }]);
  });

  it('a query gives up without calling the provider when no slot frees up in time', async () => {
    const limiter = new FakeLimiter([45_000]);
    const { p, calls } = clocked((c) => okResponse(c.body.input), {
      rateLimiter: limiter,
      queryMaxWaitMs: 20_000,
    });
    const err = (await p.embedQuery('q').catch((e: unknown) => e)) as EmbeddingError;
    expect(err).toMatchObject({ transient: true, status: 429, category: 'rate_limited' });
    expect(err.message).toBe('embedding rate limit reached');
    expect(calls).toHaveLength(0);
  });

  it('an abort while waiting for a slot rejects with the abort reason', async () => {
    const controller = new AbortController();
    const limiter = new FakeLimiter([30_000]);
    const p = new VoyageEmbeddingProvider({
      apiKey: 'k',
      model: 'voyage-4',
      dimensions: 1024,
      rateLimiter: limiter,
      fetch: () => Promise.resolve(okResponse(['a'])),
      sleep: () => {
        controller.abort(new Error('claim lost'));
        return Promise.reject(controller.signal.reason as Error);
      },
    });
    await expect(p.embedDocuments(['a'], { signal: controller.signal })).rejects.toThrow(
      'claim lost',
    );
  });
});

describe('parseRetryAfter', () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  it.each([
    ['7', 7000],
    ['0.5', 500],
    ['Sun, 13 Dec 2026 10:00:30 GMT', 30_000],
    ['99999', 3_600_000],
  ])('%s -> %i ms', (value, ms) => {
    expect(parseRetryAfter(value, now)).toBe(ms);
  });
  it.each([null, '', '0', '-5', 'soon', 'Sun, 13 Dec 2026 09:59:00 GMT'])(
    '%s -> undefined',
    (value) => {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    },
  );
});
