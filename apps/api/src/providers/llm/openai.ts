import OpenAI from 'openai';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import type { ChatModel, ChatRequest, ChatResponse } from './contract.js';
import { LlmError, type LlmCallOptions, type LlmStopReason } from './types.js';

/**
 * OpenAI adapter (fallback provider only), Chat Completions with strict JSON-schema structured
 * output. Everything SDK-specific stays in this file.
 *
 * `max_completion_tokens` and no sampling parameters, so the same code works for GPT-4o-class
 * and reasoning models. `maxRetries: 0`: the fallback is tried once, never retried
 * automatically.
 */
export interface OpenAiOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** For tests: an API base URL and a fetch implementation. */
  baseURL?: string;
  fetch?: typeof fetch;
}

const PROVIDER = 'openai';

function stopReason(reason: string | null | undefined): LlmStopReason {
  if (reason === 'stop') return 'end_turn';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  return 'other';
}

/** Reads the reply: the first choice's text (or its refusal), stop reason and model. */
export function readOpenAiResponse(res: ChatCompletion, model: string): ChatResponse {
  const answeredBy = res.model || model;
  const choice = res.choices[0];
  if (!choice) return { text: '', stopReason: 'other', model: answeredBy };
  // Structured outputs report a safety refusal here instead of schema-conforming content.
  if (choice.message.refusal) return { text: '', stopReason: 'refusal', model: answeredBy };
  return {
    text: choice.message.content ?? '',
    stopReason: stopReason(choice.finish_reason),
    model: answeredBy,
  };
}

/** Maps SDK errors to LlmError with fixed messages (SDK messages can include response bodies). */
export function toOpenAiLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new LlmError('model request timed out', true, undefined, {
      provider: PROVIDER,
      category: 'timeout',
    });
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new LlmError('model request failed', true, undefined, {
      provider: PROVIDER,
      category: 'network',
    });
  }
  if (err instanceof OpenAI.APIError) {
    const raw: unknown = (err as { status?: unknown }).status;
    const status = typeof raw === 'number' ? raw : undefined;
    const transient = status === undefined || status === 408 || status === 429 || status >= 500;
    // The request id is an opaque identifier; the SDK's message and `error` body are dropped.
    const requestId: unknown = (err as { requestID?: unknown }).requestID;
    return new LlmError(`model provider returned HTTP ${status ?? 'error'}`, transient, status, {
      provider: PROVIDER,
      ...(typeof requestId === 'string' ? { requestId } : {}),
    });
  }
  return new LlmError('model request failed', false, undefined, {
    provider: PROVIDER,
    category: 'unknown',
  });
}

export class OpenAiChatModel implements ChatModel {
  readonly provider = PROVIDER;
  readonly model: string;
  private readonly client: OpenAI;

  constructor(opts: OpenAiOptions) {
    this.model = opts.model;
    this.client = new OpenAI({
      apiKey: opts.apiKey,
      timeout: opts.timeoutMs,
      maxRetries: 0,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  async complete(req: ChatRequest, opts: LlmCallOptions = {}): Promise<ChatResponse> {
    let res: ChatCompletion;
    try {
      res = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user },
          ],
          max_completion_tokens: req.maxOutputTokens,
          ...(req.jsonSchema
            ? {
                response_format: {
                  type: 'json_schema' as const,
                  json_schema: {
                    name: req.jsonSchema.name,
                    strict: true,
                    schema: req.jsonSchema.schema,
                  },
                },
              }
            : {}),
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason as Error;
      throw toOpenAiLlmError(err);
    }
    return readOpenAiResponse(res, this.model);
  }
}
