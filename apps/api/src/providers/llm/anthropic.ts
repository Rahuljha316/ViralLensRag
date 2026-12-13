import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import {
  ANSWER_SYSTEM_PROMPT,
  REWRITE_SYSTEM_PROMPT,
  SUPPORT_OUTPUT_SCHEMA,
  SUPPORT_SYSTEM_PROMPT,
  answerQuestionText,
  rewriteUserMessage,
  supportUserMessage,
} from './prompts.js';
import {
  LlmError,
  type AnswerSegment,
  type GeneratedAnswer,
  type HistoryTurn,
  type LlmCallOptions,
  type LlmProvider,
  type LlmStopReason,
  type Passage,
  type RawCitation,
  type RewriteResult,
  SUPPORT_LABELS,
  type SupportCheckResult,
  type SupportClaim,
} from './types.js';

/**
 * Anthropic Messages API (PLAN.md §4, §12, D8). Verified against SDK 1.20.0's type definitions
 * and platform.claude.com/docs/en/build-with-claude/search-results (fetched 2026-12-12):
 * - `search_result` blocks go directly in the user message, no beta header (V8);
 * - citations come back as `search_result_location` with `source` echoed, `search_result_index`,
 *   0-based `start_block_index` and EXCLUSIVE `end_block_index`, and `cited_text` = the cited
 *   blocks' text "joined together" (V7: the separator is not specified, so the chat module
 *   compares whitespace-insensitively);
 * - `fallbacks: "default"` needs the beta endpoint and `server-side-fallback-2026-07-01`; after a
 *   fallback the response holds a `fallback` block, and only content after the last one belongs
 *   to the model that finished (V9: shape from the SDK types; not exercised live).
 * Thinking is left at the model default (adaptive; Opus 5.5 cannot disable it) and depth is set
 * with `output_config.effort`.
 */
export interface AnthropicOptions {
  apiKey: string;
  model: string;
  answerEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  rewriteEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  supportEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  refusalFallback: boolean;
  maxOutputTokens: number;
  timeoutMs: number;
  /** SDK retries on connection errors, 408, 409, 429 and 5xx. */
  maxRetries?: number;
  baseURL?: string;
  /** For tests: a fetch implementation. */
  fetch?: typeof fetch;
}

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const REWRITE_MAX_TOKENS = 4000;
const SUPPORT_MAX_TOKENS = 16_000;

const supportOutput = z.object({
  verdicts: z.array(z.object({ id: z.number().int(), label: z.enum(SUPPORT_LABELS) })),
});

/** Parses the checker's JSON; null when it is not valid JSON of the expected shape. */
export function parseSupportOutput(text: string): SupportCheckResult['verdicts'] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = supportOutput.safeParse(json);
  return parsed.success ? parsed.data.verdicts : null;
}
/** Longest standalone query accepted from the rewrite. */
export const MAX_REWRITE_CHARS = 1000;

function stopReason(reason: string | null): LlmStopReason {
  return reason === 'end_turn' || reason === 'max_tokens' || reason === 'refusal'
    ? reason
    : 'other';
}

/** Content after the last `fallback` block: the part produced by the model that finished. */
export function finalModelContent(content: readonly BetaContentBlock[]): BetaContentBlock[] {
  let start = 0;
  content.forEach((block, i) => {
    if (block.type === 'fallback') start = i + 1;
  });
  return content.slice(start);
}

/** Text blocks with their search-result citations (other citation kinds are dropped). */
export function toSegments(content: readonly BetaContentBlock[]): AnswerSegment[] {
  const segments: AnswerSegment[] = [];
  for (const block of finalModelContent(content)) {
    if (block.type !== 'text') continue;
    const citations: RawCitation[] = [];
    for (const c of block.citations ?? []) {
      if (c.type !== 'search_result_location') continue;
      citations.push({
        source: c.source,
        searchResultIndex: c.search_result_index,
        startBlockIndex: c.start_block_index,
        endBlockIndex: c.end_block_index,
        citedText: c.cited_text,
      });
    }
    segments.push({ text: block.text, citations });
  }
  return segments;
}

/** Maps SDK errors to LlmError with fixed messages (SDK messages can include response bodies). */
export function toLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  const provider = 'anthropic';
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new LlmError('model request timed out', true, undefined, {
      provider,
      category: 'timeout',
    });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new LlmError('model request failed', true, undefined, { provider, category: 'network' });
  }
  if (err instanceof Anthropic.APIError) {
    const raw: unknown = (err as { status?: unknown }).status;
    const status = typeof raw === 'number' ? raw : undefined;
    const transient = status === undefined || status === 408 || status === 429 || status >= 500;
    // The request id is an opaque identifier; the SDK's message and `error` body are dropped.
    const requestId: unknown = (err as { requestID?: unknown }).requestID;
    return new LlmError(`model provider returned HTTP ${status ?? 'error'}`, transient, status, {
      provider,
      ...(typeof requestId === 'string' ? { requestId } : {}),
    });
  }
  return new LlmError('model request failed', true, undefined, { provider });
}

export class AnthropicLlmProvider implements LlmProvider {
  readonly model: string;
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicOptions) {
    this.model = opts.model;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      timeout: opts.timeoutMs,
      maxRetries: opts.maxRetries ?? 2,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  private async create(
    params: Omit<BetaMessageCreateParamsNonStreaming, 'model' | 'betas' | 'fallbacks'>,
    opts: LlmCallOptions,
  ): Promise<BetaMessage> {
    const body: BetaMessageCreateParamsNonStreaming = {
      ...params,
      model: this.model,
      ...(this.opts.refusalFallback ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {}),
    };
    try {
      return await this.client.beta.messages.create(
        body,
        opts.signal ? { signal: opts.signal } : undefined,
      );
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason as Error;
      throw toLlmError(err);
    }
  }

  async rewriteQuery(
    input: { history: readonly HistoryTurn[]; question: string },
    opts: LlmCallOptions = {},
  ): Promise<RewriteResult> {
    const res = await this.create(
      {
        max_tokens: REWRITE_MAX_TOKENS,
        system: REWRITE_SYSTEM_PROMPT,
        output_config: { effort: this.opts.rewriteEffort },
        messages: [{ role: 'user', content: rewriteUserMessage(input.history, input.question) }],
      },
      opts,
    );
    const reason = stopReason(res.stop_reason);
    const text = finalModelContent(res.content)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim()
      .replace(/\s+/g, ' ');
    const usable = reason === 'end_turn' && text.length > 0 && text.length <= MAX_REWRITE_CHARS;
    return { text: usable ? text : null, stopReason: reason };
  }

  async generateAnswer(
    input: { passages: readonly Passage[]; question: string; standaloneQuery: string | null },
    opts: LlmCallOptions = {},
  ): Promise<GeneratedAnswer> {
    const res = await this.create(
      {
        max_tokens: this.opts.maxOutputTokens,
        system: ANSWER_SYSTEM_PROMPT,
        output_config: { effort: this.opts.answerEffort },
        messages: [
          {
            role: 'user',
            content: [
              ...input.passages.map((p) => ({
                type: 'search_result' as const,
                source: p.source,
                title: p.title,
                content: p.blocks.map((text) => ({ type: 'text' as const, text })),
                citations: { enabled: true },
              })),
              { type: 'text', text: answerQuestionText(input.question, input.standaloneQuery) },
            ],
          },
        ],
      },
      opts,
    );
    return {
      segments: toSegments(res.content),
      stopReason: stopReason(res.stop_reason),
      model: res.model,
    };
  }

  /**
   * Support checking (PLAN.md §12 step 8): plain-text input (no search_result blocks, so no
   * citations, which structured outputs do not allow) and a JSON-schema output format.
   */
  async checkSupport(
    input: { question: string; claims: readonly SupportClaim[] },
    opts: LlmCallOptions = {},
  ): Promise<SupportCheckResult> {
    const res = await this.create(
      {
        max_tokens: SUPPORT_MAX_TOKENS,
        system: SUPPORT_SYSTEM_PROMPT,
        output_config: {
          effort: this.opts.supportEffort,
          format: { type: 'json_schema', schema: SUPPORT_OUTPUT_SCHEMA },
        },
        messages: [{ role: 'user', content: supportUserMessage(input.question, input.claims) }],
      },
      opts,
    );
    const reason = stopReason(res.stop_reason);
    if (reason !== 'end_turn') return { verdicts: null, stopReason: reason };
    const text = finalModelContent(res.content)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    return { verdicts: parseSupportOutput(text), stopReason: reason };
  }
}
