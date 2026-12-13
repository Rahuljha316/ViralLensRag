import type { ChatEnv } from '../../config/env.js';
import { AnthropicLlmProvider } from './anthropic.js';
import type { LlmProvider } from './types.js';

/** The LLM provider selected by the environment (only Anthropic in v1). */
export function createLlmProvider(env: ChatEnv): LlmProvider {
  return new AnthropicLlmProvider({
    apiKey: env.ANTHROPIC_API_KEY,
    model: env.LLM_MODEL,
    answerEffort: env.LLM_ANSWER_EFFORT,
    rewriteEffort: env.LLM_REWRITE_EFFORT,
    supportEffort: env.LLM_SUPPORT_EFFORT,
    refusalFallback: env.LLM_REFUSAL_FALLBACK === 'default',
    maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS,
    timeoutMs: env.LLM_TIMEOUT_SECONDS * 1000,
  });
}
