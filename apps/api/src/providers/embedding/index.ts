import type { Pool } from 'pg';
import { PgEmbeddingRateLimiter, type EmbeddingRateLimiter } from './rateLimit.js';
import type { EmbeddingProvider } from './types.js';
import { VoyageEmbeddingProvider } from './voyage.js';

/** The settings both the worker (documents) and the API (queries) read. */
export interface EmbeddingEnv {
  EMBEDDING_PROVIDER: 'voyage';
  VOYAGE_API_KEY: string;
  EMBEDDING_MODEL: string;
  EMBEDDING_DIMENSIONS: number;
  /** Requests and tokens per minute for the key, shared by the API and the worker. */
  EMBEDDING_RPM: number;
  EMBEDDING_TPM: number;
  EMBEDDING_BATCH_SIZE?: number;
  EMBEDDING_BATCH_MAX_TOKENS?: number;
  /** Endpoint override for a local stand-in (tests, Docker mock); unset in normal use. */
  VOYAGE_BASE_URL?: string | undefined;
}

/** The database-backed rate limiter for the configured provider and limits. */
export function createEmbeddingRateLimiter(
  env: Pick<EmbeddingEnv, 'EMBEDDING_PROVIDER' | 'EMBEDDING_RPM' | 'EMBEDDING_TPM'>,
  pool: Pick<Pool, 'query'>,
): EmbeddingRateLimiter {
  return new PgEmbeddingRateLimiter(pool, env.EMBEDDING_PROVIDER, {
    rpm: env.EMBEDDING_RPM,
    tpm: env.EMBEDDING_TPM,
  });
}

/**
 * The embedding provider selected by EMBEDDING_PROVIDER (only Voyage in v1). The API and the
 * worker pass the shared database rate limiter; `null` is for tests that need no limits.
 */
export function createEmbeddingProvider(
  env: EmbeddingEnv,
  deps: { rateLimiter: EmbeddingRateLimiter | null },
): EmbeddingProvider {
  // 'voyage' is the only provider in v1 (the env schema rejects anything else). A new provider
  // is added to that enum and selected here.
  return new VoyageEmbeddingProvider({
    apiKey: env.VOYAGE_API_KEY,
    model: env.EMBEDDING_MODEL,
    dimensions: env.EMBEDDING_DIMENSIONS,
    rateLimiter: deps.rateLimiter,
    ...(env.EMBEDDING_BATCH_SIZE !== undefined ? { maxBatchInputs: env.EMBEDDING_BATCH_SIZE } : {}),
    ...(env.EMBEDDING_BATCH_MAX_TOKENS !== undefined
      ? { maxBatchTokens: env.EMBEDDING_BATCH_MAX_TOKENS }
      : {}),
    ...(env.VOYAGE_BASE_URL ? { baseUrl: env.VOYAGE_BASE_URL } : {}),
  });
}
