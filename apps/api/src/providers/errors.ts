/**
 * A coarse, log-safe classification of provider failures (no provider text involved).
 * `rejected_input`: the provider refused this request (400/413/422); `bad_response`: a reply
 * arrived but could not be used.
 */
export type ProviderErrorCategory =
  | 'timeout'
  | 'network'
  | 'auth'
  | 'rate_limited'
  | 'rejected_input'
  | 'client_error'
  | 'server_error'
  | 'bad_response'
  | 'unknown';

export function providerErrorCategory(status: number | undefined): ProviderErrorCategory {
  if (status === undefined) return 'unknown';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 413 || status === 422) return 'rejected_input';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  return 'unknown';
}

/** Optional metadata on LlmError / EmbeddingError. */
export interface ProviderErrorMeta {
  /** `gemini`, `openai`, `anthropic`, `voyage`, … */
  provider?: string;
  category?: ProviderErrorCategory;
  /** The provider's request id (OpenAI and Anthropic request ids, Gemini response id), when known. */
  requestId?: string;
}
