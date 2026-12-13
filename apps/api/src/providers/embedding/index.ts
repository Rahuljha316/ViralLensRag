import type { EmbeddingProvider } from './types.js';
import { VoyageEmbeddingProvider } from './voyage.js';

/** The settings both the worker (documents) and the API (queries) read. */
export interface EmbeddingEnv {
  EMBEDDING_PROVIDER: 'voyage';
  VOYAGE_API_KEY: string;
  EMBEDDING_MODEL: string;
  EMBEDDING_DIMENSIONS: number;
  EMBEDDING_BATCH_SIZE?: number;
  /** Endpoint override for a local stand-in (tests, Docker mock); unset in normal use. */
  VOYAGE_BASE_URL?: string | undefined;
}

/** The embedding provider selected by EMBEDDING_PROVIDER (only Voyage in v1). */
export function createEmbeddingProvider(env: EmbeddingEnv): EmbeddingProvider {
  // 'voyage' is the only provider in v1 (the env schema rejects anything else). A new provider
  // is added to that enum and selected here.
  return new VoyageEmbeddingProvider({
    apiKey: env.VOYAGE_API_KEY,
    model: env.EMBEDDING_MODEL,
    dimensions: env.EMBEDDING_DIMENSIONS,
    ...(env.EMBEDDING_BATCH_SIZE !== undefined ? { maxBatchInputs: env.EMBEDDING_BATCH_SIZE } : {}),
    ...(env.VOYAGE_BASE_URL ? { baseUrl: env.VOYAGE_BASE_URL } : {}),
  });
}
