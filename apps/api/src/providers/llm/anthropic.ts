import Anthropic from '@anthropic-ai/sdk';
import type { ChatModel, ChatRequest, ChatResponse } from './contract.js';
import { LlmError, type LlmCallOptions, type LlmStopReason } from './types.js';

/**
 * Anthropic Claude adapter, Messages API with JSON-schema structured output
 * (`output_config.format`). Everything SDK-specific stays in this file.
 *
 * No `thinking` or `effort` parameters: each model's defaults apply, so the adapter works with
 * any Claude model named in ANTHROPIC_MODEL. Thinking blocks, when the model returns them, are
 * ignored: only `text` blocks are the reply. `maxRetries: 0`: one request per operation, never
 * retried automatically. Setting the client's `timeout` also means the SDK never refuses a large
 * non-streaming `max_tokens` on its own.
 */
export interface AnthropicOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** For tests: an API base URL and a fetch implementation. */
  baseURL?: string;
  fetch?: typeof fetch;
}

const PROVIDER = 'anthropic';

function stopReason(reason: string | null | undefined): LlmStopReason {
  if (reason === 'end_turn') return 'end_turn';
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens';
  if (reason === 'refusal') return 'refusal';
  return 'other';
}

/** Reads the reply: the text blocks (thinking and other blocks ignored), stop reason and model. */
export function readAnthropicResponse(res: Anthropic.Message, model: string): ChatResponse {
  const answeredBy = res.model || model;
  const text = res.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
  const reason = stopReason(res.stop_reason);
  // A refusal carries no usable text, whatever partial output came before it.
  return { text: reason === 'refusal' ? '' : text, stopReason: reason, model: answeredBy };
}

/**
 * Maps SDK errors to LlmError with fixed messages (SDK messages can include response bodies).
 * HTTP 529 (overloaded) is a server error, like 5xx: retryable.
 */
export function toAnthropicLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new LlmError('model request timed out', true, undefined, {
      provider: PROVIDER,
      category: 'timeout',
    });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new LlmError('model request failed', true, undefined, {
      provider: PROVIDER,
      category: 'network',
    });
  }
  if (err instanceof Anthropic.APIError) {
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

export class AnthropicChatModel implements ChatModel {
  readonly provider = PROVIDER;
  readonly model: string;
  private readonly client: Anthropic;

  constructor(opts: AnthropicOptions) {
    this.model = opts.model;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      timeout: opts.timeoutMs,
      maxRetries: 0,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  async complete(req: ChatRequest, opts: LlmCallOptions = {}): Promise<ChatResponse> {
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: req.maxOutputTokens,
          system: req.system,
          messages: [{ role: 'user', content: req.user }],
          ...(req.jsonSchema
            ? { output_config: { format: { type: 'json_schema', schema: req.jsonSchema.schema } } }
            : {}),
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason as Error;
      throw toAnthropicLlmError(err);
    }
    return readAnthropicResponse(res, this.model);
  }
}
