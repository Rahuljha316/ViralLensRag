import { z } from 'zod';
import { parseRetryAfter, type EmbeddingPriority, type EmbeddingRateLimiter } from './rateLimit.js';
import { EmbeddingError, assertVectors, type EmbeddingProvider } from './types.js';

/**
 * Voyage AI embeddings (PLAN.md §4, V10). Verified against docs.voyageai.com (embeddings API
 * reference and rate-limit pages, fetched 2026-12-12):
 * - POST https://api.voyageai.com/v1/embeddings, `Authorization: Bearer <key>`;
 * - body { input: string[], model, input_type: 'document' | 'query', output_dimension,
 *   output_dtype, truncation }; voyage-4 supports 256/512/1024 (default)/2048 dimensions;
 * - response { data: [{ embedding: number[], index }], model, usage: { total_tokens } };
 * - at most 1,000 inputs and 320K tokens per request for voyage-4 (120K for voyage-4-large);
 *   32K tokens of context per input; 429 when rate limited, 4xx client errors, 5xx server errors.
 *
 * Only chunk text (with its title/section/page prefix) and query text are sent, never the
 * original file.
 *
 * Rate limits (usage tier 0, with no payment method: 3 requests and 10K tokens per minute for
 * the key, shared by the API and the worker):
 * - batches are capped at `maxBatchTokens` estimated tokens, so one request fits the per-minute
 *   token limit (a request larger than the limit would be refused however long it waited);
 * - every request first reserves its estimated tokens with the shared `rateLimiter` and waits
 *   for a slot; the reservation is then corrected with the reported `usage.total_tokens`;
 * - an HTTP 429 blocks every caller for Retry-After (or, without one, a jittered exponential
 *   backoff) and is retried. Those waits do not use up `maxAttempts`, which counts other
 *   failures only. They are bounded by `maxRateLimitWaitMs` for documents, and a query's
 *   waiting of every kind by `queryMaxWaitMs`.
 */
type InputType = 'document' | 'query';
export interface VoyageOptions {
  apiKey: string;
  model: string;
  dimensions: number;
  baseUrl?: string;
  /** Inputs per request. */
  maxBatchInputs?: number;
  /** Estimated tokens per request (the estimate over-counts); must fit the per-minute limit. */
  maxBatchTokens?: number;
  /** Attempts per request on 5xx, 401/403/408, network errors, timeouts and bad replies. */
  maxAttempts?: number;
  requestTimeoutMs?: number;
  /** Shared request/token budget. Null only where nothing is shared (tests, one-off scripts). */
  rateLimiter?: EmbeddingRateLimiter | null;
  /** Documents: total time one request may spend waiting out HTTP 429s before failing. */
  maxRateLimitWaitMs?: number;
  /** A query: total time it may wait (for a slot and after 429s) before failing. */
  queryMaxWaitMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

const responseSchema = z.object({
  data: z.array(
    z.object({ embedding: z.array(z.number()), index: z.number().int().nonnegative() }),
  ),
  usage: z.object({ total_tokens: z.number().nonnegative() }).optional(),
});

/** Conservative estimate (≈ 3 characters per token) for batching against provider limits. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3);

/** Default batch budget: fits tier 0's 10K tokens per minute, with room left for queries. */
export const DEFAULT_MAX_BATCH_TOKENS = 6000;
const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 10 * 60_000;
const DEFAULT_QUERY_MAX_WAIT_MS = 20_000;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
/** Up to this much is added to a rate-limit wait, so waiting callers do not retry in step. */
const WAIT_JITTER_MS = 250;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Marks errors raised by this adapter with the provider name, for log metadata. */
function tagged(err: unknown): unknown {
  if (err instanceof EmbeddingError) err.provider ??= 'voyage';
  return err;
}

export class VoyageEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  private readonly url: string;
  private readonly maxBatchInputs: number;
  private readonly maxBatchTokens: number;
  private readonly maxAttempts: number;
  private readonly requestTimeoutMs: number;
  private readonly rateLimiter: EmbeddingRateLimiter | null;
  private readonly maxRateLimitWaitMs: number;
  private readonly queryMaxWaitMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(private readonly opts: VoyageOptions) {
    this.model = opts.model;
    this.dimensions = opts.dimensions;
    this.url = `${(opts.baseUrl ?? 'https://api.voyageai.com/v1').replace(/\/$/, '')}/embeddings`;
    this.maxBatchInputs = Math.min(opts.maxBatchInputs ?? 128, 1000);
    this.maxBatchTokens = opts.maxBatchTokens ?? DEFAULT_MAX_BATCH_TOKENS;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.rateLimiter = opts.rateLimiter ?? null;
    this.maxRateLimitWaitMs = opts.maxRateLimitWaitMs ?? DEFAULT_MAX_RATE_LIMIT_WAIT_MS;
    this.queryMaxWaitMs = opts.queryMaxWaitMs ?? DEFAULT_QUERY_MAX_WAIT_MS;
    this.fetchFn = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  /** Splits inputs into batches under both the input-count and the token budget. */
  batches(texts: readonly string[]): string[][] {
    const out: string[][] = [];
    let batch: string[] = [];
    let tokens = 0;
    for (const t of texts) {
      const n = estimateTokens(t);
      if (
        batch.length &&
        (batch.length >= this.maxBatchInputs || tokens + n > this.maxBatchTokens)
      ) {
        out.push(batch);
        batch = [];
        tokens = 0;
      }
      batch.push(t);
      tokens += n;
    }
    if (batch.length) out.push(batch);
    return out;
  }

  async embedDocuments(
    texts: readonly string[],
    opts: { signal?: AbortSignal | undefined; onBatch?: (() => void) | undefined } = {},
  ): Promise<number[][]> {
    try {
      const vectors: number[][] = [];
      for (const batch of this.batches(texts)) {
        vectors.push(...(await this.embedBatch(batch, 'document', opts.signal)));
        opts.onBatch?.();
      }
      assertVectors(vectors, texts.length, this.dimensions);
      return vectors;
    } catch (err) {
      throw tagged(err);
    }
  }

  /** Embeds one search query (`input_type: query`); it has priority for rate-limit slots. */
  async embedQuery(
    text: string,
    opts: { signal?: AbortSignal | undefined } = {},
  ): Promise<number[]> {
    try {
      const [vector] = await this.embedBatch([text], 'query', opts.signal);
      if (!vector) throw new EmbeddingError('embedding response is missing an input', true);
      return vector;
    } catch (err) {
      throw tagged(err);
    }
  }

  private async embedBatch(
    input: string[],
    inputType: InputType,
    signal?: AbortSignal,
  ): Promise<number[][]> {
    const priority: EmbeddingPriority = inputType;
    const tokens = input.reduce((n, t) => n + estimateTokens(t), 0);
    // A query has one deadline for all its waiting. A document batch waits for a slot as long as
    // its job runs (the job's signal ends that) and bounds only its 429 waits.
    const deadline = priority === 'query' ? this.now() + this.queryMaxWaitMs : undefined;
    let failures = 0;
    let rateLimited = 0;
    let rateLimitWaitMs = 0;
    for (;;) {
      const reservation = await this.acquire(tokens, priority, deadline, signal);
      let err: EmbeddingError;
      try {
        const { vectors, usedTokens } = await this.request(input, inputType, signal);
        if (reservation !== null && usedTokens !== undefined) {
          // Best effort: if the correction fails, the (over-counted) estimate stays.
          await this.rateLimiter?.settle(reservation, usedTokens).catch(() => undefined);
        }
        return vectors;
      } catch (e) {
        if (signal?.aborted) throw signal.reason as Error;
        if (!(e instanceof EmbeddingError) || !e.transient) throw e;
        err = e;
      }

      if (err.status === 429) {
        // Rate limited: wait as long as the provider asks (or back off), and hold every other
        // caller of the key back for that long too.
        rateLimited++;
        const wait = err.retryAfterMs ?? this.backoff(rateLimited);
        await this.rateLimiter?.block(wait).catch(() => undefined);
        const tooLong =
          deadline !== undefined
            ? this.now() + wait > deadline
            : rateLimitWaitMs + wait > this.maxRateLimitWaitMs;
        if (tooLong) throw err;
        rateLimitWaitMs += wait;
        await this.sleep(wait + this.jitter(), signal);
        continue;
      }

      failures++;
      if (failures >= this.maxAttempts) throw err;
      const wait = Math.min(
        BACKOFF_MAX_MS,
        Math.max(this.backoff(failures), err.retryAfterMs ?? 0),
      );
      if (deadline !== undefined && this.now() + wait > deadline) throw err;
      await this.sleep(wait, signal);
    }
  }

  /** Waits for a rate-limit slot and returns its reservation (null without a limiter). */
  private async acquire(
    tokens: number,
    priority: EmbeddingPriority,
    deadline: number | undefined,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!this.rateLimiter) return null;
    for (;;) {
      signal?.throwIfAborted();
      const slot = await this.rateLimiter.reserve(tokens, priority);
      if (slot.id !== null) return slot.id;
      if (deadline !== undefined && this.now() + slot.waitMs > deadline) {
        throw new EmbeddingError('embedding rate limit reached', true, 429, slot.waitMs, {
          category: 'rate_limited',
        });
      }
      await this.sleep(slot.waitMs + this.jitter(), signal);
    }
  }

  /** Exponential backoff with jitter: a random delay in [d/2, d], d = 1s, 2s, 4s, ... 60s. */
  private backoff(n: number): number {
    const d = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
    return d / 2 + (this.random() * d) / 2;
  }

  private jitter(): number {
    return Math.floor(this.random() * WAIT_JITTER_MS);
  }

  private async request(
    input: string[],
    inputType: InputType,
    signal?: AbortSignal,
  ): Promise<{ vectors: number[][]; usedTokens: number | undefined }> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          input,
          model: this.model,
          input_type: inputType,
          output_dimension: this.dimensions,
          output_dtype: 'float',
          truncation: true,
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      if (signal?.aborted) throw signal.reason as Error;
      // Network failure or request timeout. The cause is not attached: it may echo the request.
      throw new EmbeddingError(
        timeout.aborted ? 'embedding request timed out' : 'embedding request failed',
        true,
        undefined,
        undefined,
        { category: timeout.aborted ? 'timeout' : 'network' },
      );
    }

    if (!res.ok) {
      // The body is discarded unread: provider error details can quote the input.
      await res.body?.cancel().catch(() => undefined);
      const status = res.status;
      throw new EmbeddingError(
        `embedding provider returned HTTP ${status}`,
        // 400/413/422: the provider rejected this input; retrying cannot help. Anything else
        // (401/403 misconfiguration, 408, 429, 5xx) may recover and is retried.
        !(status === 400 || status === 413 || status === 422),
        status,
        parseRetryAfter(res.headers.get('retry-after'), this.now()),
      );
    }

    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new EmbeddingError('embedding response was not JSON', true, res.status);
    }
    const parsed = responseSchema.safeParse(json);
    if (!parsed.success)
      throw new EmbeddingError('embedding response had an unexpected shape', true);
    const out: number[][] = new Array<number[]>(input.length);
    for (const item of parsed.data.data) {
      if (item.index >= input.length || out[item.index]) {
        throw new EmbeddingError('embedding response had an invalid index', true);
      }
      out[item.index] = item.embedding;
    }
    for (let i = 0; i < input.length; i++) {
      if (!out[i]) throw new EmbeddingError('embedding response is missing an input', true);
    }
    assertVectors(out, input.length, this.dimensions);
    return { vectors: out, usedTokens: parsed.data.usage?.total_tokens };
  }
}
