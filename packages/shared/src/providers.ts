import { z } from 'zod';

/** LLM providers the API can be configured with (LLM_PROVIDER / LLM_FALLBACK_PROVIDER). */
export const LLM_PROVIDER_NAMES = ['gemini', 'openai', 'anthropic'] as const;
export type LlmProviderId = (typeof LLM_PROVIDER_NAMES)[number];

/**
 * `GET /api/meta/providers`: which third parties receive document text in this deployment, for
 * the data-use notice. Provider names only: no models, keys or other configuration.
 */
export const providersResponseSchema = z.object({
  /** Embeddings (indexing and search queries): always Voyage AI. */
  embeddings: z.literal('voyage'),
  /** Generates and checks every answer. */
  llm: z.enum(LLM_PROVIDER_NAMES),
  /** Called only after a temporary failure of `llm`; null when no fallback is configured. */
  llmFallback: z.enum(LLM_PROVIDER_NAMES).nullable(),
});
export type ProvidersResponse = z.infer<typeof providersResponseSchema>;
