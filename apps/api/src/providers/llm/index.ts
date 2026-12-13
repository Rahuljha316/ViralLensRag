import type { Logger } from 'pino';
import type { ChatEnv } from '../../config/env.js';
import { ContractLlmProvider } from './contract.js';
import { FallbackLlmProvider } from './fallback.js';
import { GeminiChatModel } from './gemini.js';
import { OpenAiChatModel } from './openai.js';
import type { LlmProvider } from './types.js';

/**
 * The LLM provider selected by the environment: Gemini is the primary provider for every
 * operation; OpenAI is a fallback only, built only when OPENAI_API_KEY is set (fallback.ts has
 * the policy). Both use the same contract, output limit and timeout.
 */
export function createLlmProvider(env: ChatEnv, logger: Logger): LlmProvider {
  const limits = { maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS };
  const timeoutMs = env.LLM_TIMEOUT_SECONDS * 1000;
  const primary = new ContractLlmProvider(
    new GeminiChatModel({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL, timeoutMs }),
    limits,
  );
  const fallback = env.OPENAI_API_KEY
    ? new ContractLlmProvider(
        new OpenAiChatModel({ apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL, timeoutMs }),
        limits,
      )
    : null;
  return new FallbackLlmProvider(primary, fallback, logger);
}
