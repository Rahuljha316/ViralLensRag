import type { Logger } from 'pino';
import type { ProviderErrorCategory } from '../errors.js';
import type { LlmOperation } from './contract.js';
import {
  LlmError,
  type GeneratedAnswer,
  type HistoryTurn,
  type LlmCallOptions,
  type LlmProvider,
  type Passage,
  type RewriteResult,
  type SupportCheckResult,
  type SupportClaim,
} from './types.js';

/**
 * Primary/fallback policy (provider migration, before M6). ONE policy for every LLM operation
 * (query rewrite, answer generation, support checking):
 *
 * - Every call goes to the primary provider (LLM_PROVIDER) first. When it succeeds, the fallback
 *   is never called: not in parallel, not proactively, not to "compare".
 * - The fallback exists only when LLM_FALLBACK_PROVIDER names one. It is called once, only when
 *   the primary failed with a RETRYABLE provider failure: rate limit / quota exhausted (429),
 *   timeout, temporary network failure, or 5xx / temporary unavailability.
 * - Permanent failures (authentication, invalid model or configuration, malformed or rejected
 *   requests, unclassifiable errors) are NOT retried elsewhere: they would fail the same way, and
 *   hiding a misconfigured primary behind a silent fallback would spend the fallback's quota on
 *   every request. They surface as the existing safe 503.
 * - A reply that arrived but is unusable (refusal, truncation, malformed JSON) is not a provider
 *   failure: it goes back to the chat module, whose existing handling applies.
 * - No fallback configured (LLM_FALLBACK_PROVIDER empty, the default): the primary's error is
 *   returned as is.
 * - Fallback failure: its LlmError propagates; the chat module answers with the existing safe
 *   error (503, nothing saved).
 * - A client abort is never a reason to fall back.
 *
 * No automatic retries anywhere: each adapter is built with SDK retries disabled, so one
 * operation costs at most one primary call plus, on a retryable failure, one fallback call.
 *
 * Every call logs safe metadata only: operation, provider, model, whether the fallback was used,
 * and the primary's error category/status. Never keys, prompts, passages, questions or answers.
 */

const RETRYABLE: ReadonlySet<ProviderErrorCategory> = new Set([
  'rate_limited',
  'timeout',
  'network',
  'server_error',
]);

/** True when a failure may succeed elsewhere: 429/quota, timeout, network, 5xx. */
export function isFallbackEligible(err: unknown): boolean {
  return err instanceof LlmError && RETRYABLE.has(err.category);
}

/** An LlmProvider with a provider name (`gemini`, `openai`, `anthropic`) for logs and metadata. */
export interface NamedLlmProvider extends LlmProvider {
  readonly provider: string;
}

interface Tagged {
  provider?: string;
  fallbackUsed?: boolean;
}

export class FallbackLlmProvider implements LlmProvider {
  /** The primary model: what a normal request uses. */
  readonly model: string;

  constructor(
    private readonly primary: NamedLlmProvider,
    /** Null when no fallback is configured (LLM_FALLBACK_PROVIDER empty). */
    private readonly fallback: NamedLlmProvider | null,
    private readonly logger: Logger,
  ) {
    this.model = primary.model;
  }

  private async run<T extends Tagged>(
    operation: LlmOperation,
    fn: (p: LlmProvider) => Promise<T>,
    opts: LlmCallOptions,
  ): Promise<T> {
    const base = { operation, primary: this.primary.provider };
    let primaryError: LlmError;
    try {
      const out = await fn(this.primary);
      this.logger.info(
        {
          ...base,
          provider: this.primary.provider,
          model: this.primary.model,
          fallbackUsed: false,
        },
        'llm call handled',
      );
      return { ...out, provider: this.primary.provider, fallbackUsed: false };
    } catch (err) {
      if (opts.signal?.aborted || !(err instanceof LlmError)) throw err;
      primaryError = err;
    }

    const failure = {
      primaryCategory: primaryError.category,
      ...(primaryError.status !== undefined ? { primaryStatus: primaryError.status } : {}),
    };
    if (!isFallbackEligible(primaryError)) {
      this.logger.warn(
        { ...base, ...failure, fallbackUsed: false, reason: 'not_retryable' },
        'llm call failed; error is not eligible for fallback',
      );
      throw primaryError;
    }
    if (!this.fallback) {
      this.logger.warn(
        { ...base, ...failure, fallbackUsed: false, reason: 'no_fallback_configured' },
        'llm call failed; no fallback provider configured',
      );
      throw primaryError;
    }

    try {
      const out = await fn(this.fallback);
      this.logger.warn(
        {
          ...base,
          ...failure,
          provider: this.fallback.provider,
          model: this.fallback.model,
          fallbackUsed: true,
        },
        'llm call handled by fallback provider',
      );
      return { ...out, provider: this.fallback.provider, fallbackUsed: true };
    } catch (err) {
      if (opts.signal?.aborted || !(err instanceof LlmError)) throw err;
      this.logger.warn(
        {
          ...base,
          ...failure,
          provider: this.fallback.provider,
          fallbackUsed: true,
          fallbackCategory: err.category,
          ...(err.status !== undefined ? { fallbackStatus: err.status } : {}),
        },
        'llm call failed on primary and fallback providers',
      );
      throw err;
    }
  }

  rewriteQuery(
    input: { history: readonly HistoryTurn[]; question: string },
    opts: LlmCallOptions = {},
  ): Promise<RewriteResult> {
    return this.run('rewrite', (p) => p.rewriteQuery(input, opts), opts);
  }

  generateAnswer(
    input: { passages: readonly Passage[]; question: string; standaloneQuery: string | null },
    opts: LlmCallOptions = {},
  ): Promise<GeneratedAnswer> {
    return this.run('answer', (p) => p.generateAnswer(input, opts), opts);
  }

  checkSupport(
    input: { question: string; claims: readonly SupportClaim[] },
    opts: LlmCallOptions = {},
  ): Promise<SupportCheckResult> {
    return this.run('support', (p) => p.checkSupport(input, opts), opts);
  }
}
