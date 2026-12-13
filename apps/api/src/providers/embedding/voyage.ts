import { z } from 'zod';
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
 */
type InputType = 'document' | 'query';
export interface VoyageOptions {
  apiKey: string;
  model: string;
  dimensions: number;
  baseUrl?: string;
  /** Inputs per request. */
  maxBatchInputs?: number;
  /** Estimated tokens per request; kept well under the provider limit (estimate is rough). */
  maxBatchTokens?: number;
  /** Attempts per request on 429, 5xx, network errors and timeouts. */
  maxAttempts?: number;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const responseSchema = z.object({
  data: z.array(
    z.object({ embedding: z.array(z.number()), index: z.number().int().nonnegative() }),
  ),
});

/** Conservative estimate (≈ 3 characters per token) for batching against provider limits. */
const estimateTokens = (text: string): number => Math.ceil(text.length / 3);

const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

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
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly opts: VoyageOptions) {
    this.model = opts.model;
    this.dimensions = opts.dimensions;
    this.url = `${(opts.baseUrl ?? 'https://api.voyageai.com/v1').replace(/\/$/, '')}/embeddings`;
    this.maxBatchInputs = Math.min(opts.maxBatchInputs ?? 128, 1000);
    this.maxBatchTokens = opts.maxBatchTokens ?? 100_000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.fetchFn = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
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
    opts: { signal?: AbortSignal | undefined } = {},
  ): Promise<number[][]> {
    try {
      const vectors: number[][] = [];
      for (const batch of this.batches(texts)) {
        vectors.push(...(await this.embedBatch(batch, 'document', opts.signal)));
      }
      assertVectors(vectors, texts.length, this.dimensions);
      return vectors;
    } catch (err) {
      throw tagged(err);
    }
  }

  /** Embeds one search query (`input_type: query`), with the same retries as documents. */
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
    let lastError: EmbeddingError | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      signal?.throwIfAborted();
      let retryAfterMs: number | undefined;
      try {
        return await this.request(input, inputType, signal);
      } catch (err) {
        if (signal?.aborted) throw signal.reason as Error;
        if (!(err instanceof EmbeddingError) || !err.transient) throw err;
        lastError = err;
        retryAfterMs = err.retryAfterMs;
      }
      if (attempt === this.maxAttempts) break;
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
      const jittered = backoff / 2 + (this.random() * backoff) / 2;
      await this.sleep(Math.min(BACKOFF_MAX_MS, Math.max(jittered, retryAfterMs ?? 0)), signal);
    }
    throw lastError ?? new EmbeddingError('embedding failed', true);
  }

  private async request(
    input: string[],
    inputType: InputType,
    signal?: AbortSignal,
  ): Promise<number[][]> {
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
      const retryAfter = Number(res.headers.get('retry-after'));
      throw new EmbeddingError(
        `embedding provider returned HTTP ${status}`,
        // 400/413/422: the provider rejected this input; retrying cannot help. Anything else
        // (401/403 misconfiguration, 408, 429, 5xx) may recover and is retried.
        !(status === 400 || status === 413 || status === 422),
        status,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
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
    return out;
  }
}
