import { Writable } from 'node:stream';
import type { Logger } from 'pino';
import { createLogger } from '../../src/logger.js';
import type {
  ChatModel,
  ChatRequest,
  ChatResponse,
  LlmOperation,
} from '../../src/providers/llm/contract.js';
import { LlmError, type LlmCallOptions } from '../../src/providers/llm/types.js';
import type { ProviderErrorCategory } from '../../src/providers/errors.js';

/**
 * A provider endpoint scripted per operation, for testing the shared contract and the
 * primary/fallback policy without an SDK. Records every request it receives.
 */
export class ScriptedChatModel implements ChatModel {
  readonly calls: ChatRequest[] = [];
  handlers: Partial<
    Record<LlmOperation, (req: ChatRequest, opts: LlmCallOptions) => Promise<ChatResponse>>
  > = {};

  constructor(
    readonly provider: string,
    readonly model: string,
  ) {}

  complete(req: ChatRequest, opts: LlmCallOptions = {}): Promise<ChatResponse> {
    this.calls.push(req);
    const handler = this.handlers[req.operation];
    if (!handler) return Promise.reject(new Error(`no handler for ${req.operation}`));
    return handler(req, opts);
  }

  callsFor(operation: LlmOperation): ChatRequest[] {
    return this.calls.filter((c) => c.operation === operation);
  }
}

export const ok = (text: string, model = 'm'): Promise<ChatResponse> =>
  Promise.resolve({ text, stopReason: 'end_turn', model });

/** An adapter-shaped failure: what GeminiChatModel / OpenAiChatModel throw. */
export function providerError(
  provider: string,
  category: ProviderErrorCategory,
  status?: number,
): LlmError {
  const transient = ['rate_limited', 'timeout', 'network', 'server_error'].includes(category);
  return new LlmError(`model provider failed (${category})`, transient, status, {
    provider,
    category,
  });
}

/** A logger writing JSON lines to memory. */
export function memoryLogger(): { logger: Logger; lines: () => Record<string, unknown>[] } {
  const out: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      out.push(chunk.toString());
      cb();
    },
  });
  return {
    logger: createLogger('trace', stream),
    lines: () =>
      out
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

/** A fetch stub recording request URLs and JSON bodies. */
export function recordingFetch(
  respond: (url: string, body: Record<string, unknown>) => Response | Promise<Response>,
): {
  fetch: typeof fetch;
  calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[];
} {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
    [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse((init?.body as string | undefined) ?? '{}') as Record<string, unknown>;
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body });
    // Honour aborts the way fetch does.
    init?.signal?.throwIfAborted();
    return respond(url, body);
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}
