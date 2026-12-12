// M3 / V10: Voyage embedding adapter against a mocked HTTP layer (no network, no key needed).
import { describe, expect, it } from 'vitest';
import { EmbeddingError } from '../../src/providers/embedding/types.js';
import {
  VoyageEmbeddingProvider,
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

  it.each([429, 500, 503, 401, 408])(
    'retries HTTP %i with backoff, then succeeds',
    async (status) => {
      const { p, calls, sleeps } = provider((c, n) =>
        n < 3 ? new Response('busy', { status }) : okResponse(c.body.input),
      );
      await expect(p.embedDocuments(['a'])).resolves.toHaveLength(1);
      expect(calls).toHaveLength(3);
      expect(sleeps).toEqual([750, 1500]);
    },
  );

  it('honours Retry-After', async () => {
    const { p, sleeps } = provider((c, n) =>
      n === 1
        ? new Response('', { status: 429, headers: { 'retry-after': '7' } })
        : okResponse(c.body.input),
    );
    await p.embedDocuments(['a']);
    expect(sleeps).toEqual([7000]);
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
