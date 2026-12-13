import {
  providerErrorCategory,
  type ProviderErrorCategory,
  type ProviderErrorMeta,
} from '../errors.js';

/**
 * Embedding provider (PLAN.md §4). Selected by environment variables; each chunk records the
 * provider's `model`, and retrieval filters on the configured model.
 */
export interface EmbeddingProvider {
  /** Recorded in `chunks.embedding_model`. */
  readonly model: string;
  readonly dimensions: number;
  /**
   * One vector per input, in input order (`input_type: document`). `onBatch` is called after
   * each request succeeds (ingestion uses it as a progress heartbeat).
   */
  embedDocuments(
    texts: readonly string[],
    opts?: { signal?: AbortSignal | undefined; onBatch?: (() => void) | undefined },
  ): Promise<number[][]>;
  /** One vector for a search query (`input_type: query`), in the same space as documents. */
  embedQuery(text: string, opts?: { signal?: AbortSignal | undefined }): Promise<number[]>;
}

/**
 * A provider failure. `transient` errors (network, timeouts, 429, 5xx, authentication, malformed
 * responses) are retried by the job queue; non-transient ones (the provider rejected the input)
 * fail the version. Messages never contain input text or response bodies.
 */
export class EmbeddingError extends Error {
  override readonly name = 'EmbeddingError';
  constructor(
    message: string,
    readonly transient: boolean,
    readonly status?: number,
    /** From a Retry-After header. */
    readonly retryAfterMs?: number,
    meta: ProviderErrorMeta = {},
  ) {
    super(message);
    this.provider = meta.provider;
    this.category =
      meta.category ??
      (status !== undefined && status >= 400 ? providerErrorCategory(status) : 'bad_response');
  }

  /** `voyage`; set by the adapter at its boundary. Undefined for errors from test fakes. */
  provider: string | undefined;
  readonly category: ProviderErrorCategory;
}

/** Throws unless `vectors` has one finite vector of `dimensions` per input. */
export function assertVectors(
  vectors: readonly number[][],
  count: number,
  dimensions: number,
): void {
  if (vectors.length !== count) {
    throw new EmbeddingError(`expected ${count} embeddings, got ${vectors.length}`, true);
  }
  for (const v of vectors) {
    if (v.length !== dimensions || !v.every((x) => Number.isFinite(x))) {
      throw new EmbeddingError('embedding has the wrong dimension or non-finite values', true);
    }
  }
}
