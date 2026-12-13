import {
  ApiError,
  FinishReason,
  GoogleGenAI,
  type GenerateContentConfig,
  type GenerateContentResponse,
} from '@google/genai';
import type { ChatModel, ChatRequest, ChatResponse } from './contract.js';
import { LlmError, type LlmCallOptions, type LlmStopReason } from './types.js';

/**
 * Gemini adapter (primary provider), `@google/genai` 3.x `models.generateContent`.
 *
 * Everything SDK-specific stays in this file: the request shape (system instruction, JSON
 * response schema via `responseJsonSchema`), reading candidates/parts/finish reasons, and error
 * classification. Thinking is left at the model's default.
 *
 * No retries: `retryOptions.attempts = 1`, so a 429 goes straight to the fallback policy instead
 * of spending more quota. The timeout is ours (an AbortSignal covering the whole call, body
 * included), so a timeout is told apart from the caller's abort.
 */
export interface GeminiOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** For tests: an API base URL and a fetch implementation. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

const PROVIDER = 'gemini';

/** Finish reasons that mean the provider's safety or policy systems withheld the reply. */
const BLOCKED: ReadonlySet<string> = new Set([
  FinishReason.SAFETY,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
  FinishReason.IMAGE_SAFETY,
  FinishReason.IMAGE_PROHIBITED_CONTENT,
]);

function stopReason(reason: string | undefined): LlmStopReason {
  if (reason === FinishReason.STOP) return 'end_turn';
  if (reason === FinishReason.MAX_TOKENS) return 'max_tokens';
  if (reason !== undefined && BLOCKED.has(reason)) return 'refusal';
  return 'other';
}

/** Reads the reply: text of the first candidate's non-thought parts, stop reason and model. */
export function readGeminiResponse(res: GenerateContentResponse, model: string): ChatResponse {
  const answeredBy = res.modelVersion ?? model;
  if (res.promptFeedback?.blockReason) {
    return { text: '', stopReason: 'refusal', model: answeredBy };
  }
  const candidate = res.candidates?.[0];
  if (!candidate) return { text: '', stopReason: 'other', model: answeredBy };
  const text = (candidate.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return { text, stopReason: stopReason(candidate.finishReason), model: answeredBy };
}

/** Network failures surface from fetch as TypeError (undici) or system errors with a code. */
function isNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  const code = (err as { code?: unknown; cause?: { code?: unknown } } | null)?.cause?.code;
  const own = (err as { code?: unknown } | null)?.code;
  return [code, own].some(
    (c) => typeof c === 'string' && /^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR)/.test(c),
  );
}

/**
 * Maps a Gemini failure to an LlmError with a fixed message (the SDK's message carries the
 * response body). The Gemini API reports an invalid API key as HTTP 400 with reason
 * `API_KEY_INVALID`: classified as `auth`, so it is never mistaken for a retryable failure.
 */
export function toGeminiLlmError(err: unknown, timedOut: boolean): LlmError {
  if (err instanceof LlmError) return err;
  if (timedOut) {
    return new LlmError('model request timed out', true, undefined, {
      provider: PROVIDER,
      category: 'timeout',
    });
  }
  if (err instanceof ApiError) {
    const status = typeof err.status === 'number' ? err.status : undefined;
    const keyInvalid = status === 400 && /API_KEY_INVALID|API key not valid/i.test(err.message);
    const transient = status === undefined || status === 408 || status === 429 || status >= 500;
    return new LlmError(
      `model provider returned HTTP ${status ?? 'error'}`,
      transient && !keyInvalid,
      status,
      { provider: PROVIDER, ...(keyInvalid ? { category: 'auth' as const } : {}) },
    );
  }
  if (isNetworkError(err)) {
    return new LlmError('model request failed', true, undefined, {
      provider: PROVIDER,
      category: 'network',
    });
  }
  // Unclassifiable (SDK or response-shape error): permanent, never a fallback trigger.
  return new LlmError('model request failed', false, undefined, {
    provider: PROVIDER,
    category: 'unknown',
  });
}

export class GeminiChatModel implements ChatModel {
  readonly provider = PROVIDER;
  readonly model: string;
  private readonly client: GoogleGenAI;

  constructor(private readonly opts: GeminiOptions) {
    this.model = opts.model;
    this.client = new GoogleGenAI({
      apiKey: opts.apiKey,
      httpOptions: {
        retryOptions: { attempts: 1 },
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
      },
    });
  }

  async complete(req: ChatRequest, opts: LlmCallOptions = {}): Promise<ChatResponse> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const config: GenerateContentConfig = {
      systemInstruction: req.system,
      maxOutputTokens: req.maxOutputTokens,
      abortSignal: signal,
      ...(req.jsonSchema
        ? { responseMimeType: 'application/json', responseJsonSchema: req.jsonSchema.schema }
        : {}),
    };
    let res: GenerateContentResponse;
    try {
      res = await this.client.models.generateContent({
        model: this.model,
        contents: [{ role: 'user', parts: [{ text: req.user }] }],
        config,
      });
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason as Error;
      throw toGeminiLlmError(err, timeout.aborted);
    }
    return readGeminiResponse(res, this.model);
  }
}
