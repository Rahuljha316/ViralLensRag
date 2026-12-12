import type { WorkerEnv } from '../../config/env.js';
import type { EmbeddingProvider } from './types.js';
import { VoyageEmbeddingProvider } from './voyage.js';

/** The embedding provider selected by EMBEDDING_PROVIDER (only Voyage in v1). */
export function createEmbeddingProvider(
  env: Pick<
    WorkerEnv,
    | 'EMBEDDING_PROVIDER'
    | 'VOYAGE_API_KEY'
    | 'EMBEDDING_MODEL'
    | 'EMBEDDING_DIMENSIONS'
    | 'EMBEDDING_BATCH_SIZE'
  >,
): EmbeddingProvider {
  // 'voyage' is the only provider in v1 (the env schema rejects anything else). A new provider
  // is added to that enum and selected here.
  return new VoyageEmbeddingProvider({
    apiKey: env.VOYAGE_API_KEY,
    model: env.EMBEDDING_MODEL,
    dimensions: env.EMBEDDING_DIMENSIONS,
    maxBatchInputs: env.EMBEDDING_BATCH_SIZE,
  });
}
