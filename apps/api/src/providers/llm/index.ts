import type { Logger } from 'pino';
import {
  LLM_API_KEY_VARS,
  LLM_MODEL_VARS,
  type ChatEnv,
  type LlmProviderName,
} from '../../config/env.js';
import { AnthropicChatModel } from './anthropic.js';
import { ContractLlmProvider, type ChatModel } from './contract.js';
import { FallbackLlmProvider } from './fallback.js';
import { GeminiChatModel } from './gemini.js';
import { OpenAiChatModel } from './openai.js';
import type { LlmProvider } from './types.js';

/** What the deployment uses, for logs and the user-facing data-use notice. Names only. */
export interface LlmSelection {
  provider: LlmProviderName;
  model: string;
  fallback: { provider: LlmProviderName; model: string } | null;
}

type LlmEnv = Pick<
  ChatEnv,
  | 'LLM_PROVIDER'
  | 'LLM_FALLBACK_PROVIDER'
  | 'GEMINI_API_KEY'
  | 'GEMINI_MODEL'
  | 'OPENAI_API_KEY'
  | 'OPENAI_MODEL'
  | 'ANTHROPIC_API_KEY'
  | 'ANTHROPIC_MODEL'
  | 'GEMINI_BASE_URL'
  | 'OPENAI_BASE_URL'
  | 'ANTHROPIC_BASE_URL'
>;

export function llmSelection(env: LlmEnv): LlmSelection {
  const fallback = env.LLM_FALLBACK_PROVIDER;
  return {
    provider: env.LLM_PROVIDER,
    model: env[LLM_MODEL_VARS[env.LLM_PROVIDER]],
    fallback: fallback ? { provider: fallback, model: env[LLM_MODEL_VARS[fallback]] } : null,
  };
}

/**
 * One provider's chat endpoint, built from its key and model. Throws if the key is missing:
 * chatEnvSchema requires the selected providers' keys, so this only guards callers that skip it.
 */
export function createChatModel(
  provider: LlmProviderName,
  env: LlmEnv,
  timeoutMs: number,
): ChatModel {
  const apiKey = env[LLM_API_KEY_VARS[provider]];
  if (!apiKey) throw new Error(`${LLM_API_KEY_VARS[provider]} is not set`);
  const model = env[LLM_MODEL_VARS[provider]];
  switch (provider) {
    case 'gemini':
      return new GeminiChatModel({
        apiKey,
        model,
        timeoutMs,
        ...optional('baseUrl', env.GEMINI_BASE_URL),
      });
    case 'openai':
      return new OpenAiChatModel({
        apiKey,
        model,
        timeoutMs,
        ...optional('baseURL', env.OPENAI_BASE_URL),
      });
    case 'anthropic':
      return new AnthropicChatModel({
        apiKey,
        model,
        timeoutMs,
        ...optional('baseURL', env.ANTHROPIC_BASE_URL),
      });
  }
}

/**
 * The LLM provider selected by the environment. LLM_PROVIDER (default Gemini) handles every
 * operation. A fallback client is built only when LLM_FALLBACK_PROVIDER names one: an API key
 * on its own never enables a fallback (fallback.ts has the policy). Every provider uses the same
 * contract, output limit and timeout.
 */
export function createLlmProvider(env: ChatEnv, logger: Logger): LlmProvider {
  const limits = { maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS };
  const timeoutMs = env.LLM_TIMEOUT_SECONDS * 1000;
  const primary = new ContractLlmProvider(
    createChatModel(env.LLM_PROVIDER, env, timeoutMs),
    limits,
  );
  const fallback = env.LLM_FALLBACK_PROVIDER
    ? new ContractLlmProvider(createChatModel(env.LLM_FALLBACK_PROVIDER, env, timeoutMs), limits)
    : null;
  return new FallbackLlmProvider(primary, fallback, logger);
}

/** `{ [key]: value }` when a value is set, else `{}` (exactOptionalPropertyTypes-safe). */
function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value ? ({ [key]: value } as Record<K, string>) : {};
}

const BASE_URL_VARS = [
  'VOYAGE_BASE_URL',
  'GEMINI_BASE_URL',
  'OPENAI_BASE_URL',
  'ANTHROPIC_BASE_URL',
] as const;

/** Names of the `*_BASE_URL` settings in use, for startup logs. Never the URLs themselves. */
export function overriddenEndpoints(
  env: Partial<Record<(typeof BASE_URL_VARS)[number], string | undefined>>,
): string[] {
  return BASE_URL_VARS.filter((name) => Boolean(env[name]));
}
