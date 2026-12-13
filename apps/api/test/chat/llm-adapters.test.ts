// Provider migration and selection: the Gemini, OpenAI and Anthropic adapters against a stubbed HTTP layer (no network,
// no key). Verifies the request each SDK sends, how replies and finish reasons are read, error
// classification (which decides fallback eligibility), no automatic retries, timeouts and aborts.
// This is NOT live validation of either provider: see `pnpm smoke:llm`.
import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '../../src/providers/llm/contract.js';
import { isFallbackEligible } from '../../src/providers/llm/fallback.js';
import { AnthropicChatModel } from '../../src/providers/llm/anthropic.js';
import { GeminiChatModel } from '../../src/providers/llm/gemini.js';
import { OpenAiChatModel } from '../../src/providers/llm/openai.js';
import { LlmError } from '../../src/providers/llm/types.js';
import { recordingFetch } from '../helpers/llm.js';

const SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false,
};
const REQ: ChatRequest = {
  operation: 'answer',
  system: 'SYSTEM PROMPT',
  user: 'USER MESSAGE',
  jsonSchema: { name: 'answer', schema: SCHEMA },
  maxOutputTokens: 777,
};
const PLAIN: ChatRequest = { operation: 'rewrite', system: 'S', user: 'U', maxOutputTokens: 10 };

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function failure(p: Promise<unknown>): Promise<LlmError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LlmError);
  return err as LlmError;
}

// ---------------------------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------------------------

function geminiReply(parts: unknown[], finishReason = 'STOP', extra: Record<string, unknown> = {}) {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason, index: 0 }],
    modelVersion: 'gemini-3.5-flash-lite-001',
    ...extra,
  };
}

function gemini(
  respond: Parameters<typeof recordingFetch>[0],
  timeoutMs = 5000,
): { m: GeminiChatModel; calls: ReturnType<typeof recordingFetch>['calls'] } {
  const { fetch, calls } = recordingFetch(respond);
  const m = new GeminiChatModel({
    apiKey: 'test-gemini-key',
    model: 'gemini-test',
    timeoutMs,
    baseUrl: 'http://gemini.test',
    fetch,
  });
  return { m, calls };
}

describe('Gemini adapter', () => {
  it('sends the system prompt, user message, output limit and JSON schema', async () => {
    const { m, calls } = gemini(() => json(geminiReply([{ text: '{"ok":true}' }])));
    const out = await m.complete(REQ);
    expect(out).toEqual({
      text: '{"ok":true}',
      stopReason: 'end_turn',
      model: 'gemini-3.5-flash-lite-001',
    });
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c?.url).toContain('models/gemini-test:generateContent');
    expect(c?.headers['x-goog-api-key']).toBe('test-gemini-key');
    expect(c?.body).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: 'USER MESSAGE' }] }],
      systemInstruction: { parts: [{ text: 'SYSTEM PROMPT' }] },
      generationConfig: {
        maxOutputTokens: 777,
        responseMimeType: 'application/json',
        responseJsonSchema: SCHEMA,
      },
    });
  });

  it('plain-text operations send no schema', async () => {
    const { m, calls } = gemini(() => json(geminiReply([{ text: 'q' }])));
    await m.complete(PLAIN);
    const gen = calls[0]?.body.generationConfig as Record<string, unknown>;
    expect(gen).not.toHaveProperty('responseJsonSchema');
    expect(gen).not.toHaveProperty('responseMimeType');
  });

  it('ignores thought parts and maps finish reasons and blocked prompts', async () => {
    const cases: [unknown, string, string][] = [
      [
        geminiReply([{ text: 'thinking…', thought: true }, { text: 'answer' }]),
        'answer',
        'end_turn',
      ],
      [geminiReply([{ text: '{"ok":' }], 'MAX_TOKENS'), '{"ok":', 'max_tokens'],
      [geminiReply([], 'SAFETY'), '', 'refusal'],
      [geminiReply([], 'PROHIBITED_CONTENT'), '', 'refusal'],
      [geminiReply([{ text: 'x' }], 'RECITATION'), 'x', 'other'],
      [{ promptFeedback: { blockReason: 'SAFETY' } }, '', 'refusal'],
      [{ candidates: [] }, '', 'other'],
    ];
    for (const [body, text, stopReason] of cases) {
      const { m } = gemini(() => json(body));
      expect(await m.complete(REQ)).toMatchObject({ text, stopReason });
    }
  });

  it.each([
    [429, 'RESOURCE_EXHAUSTED', 'rate_limited', true],
    [500, 'INTERNAL', 'server_error', true],
    [503, 'UNAVAILABLE', 'server_error', true],
    [504, 'DEADLINE_EXCEEDED', 'server_error', true],
    [401, 'UNAUTHENTICATED', 'auth', false],
    [403, 'PERMISSION_DENIED', 'auth', false],
    [404, 'NOT_FOUND', 'client_error', false],
    [400, 'INVALID_ARGUMENT', 'rejected_input', false],
  ])(
    'HTTP %i (%s): category %s, fallback eligible %s; never retried',
    async (status, s, cat, eligible) => {
      const { m, calls } = gemini(() =>
        json({ error: { code: status, message: 'provider text', status: s } }, status),
      );
      const err = await failure(m.complete(REQ));
      expect(err).toMatchObject({ provider: 'gemini', status, category: cat });
      expect(err.message).not.toContain('provider text');
      expect(isFallbackEligible(err)).toBe(eligible);
      expect(calls).toHaveLength(1);
    },
  );

  it('an invalid API key (HTTP 400 API_KEY_INVALID) is an auth error, not eligible for fallback', async () => {
    const { m } = gemini(() =>
      json(
        {
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
            details: [{ reason: 'API_KEY_INVALID' }],
          },
        },
        400,
      ),
    );
    const err = await failure(m.complete(REQ));
    expect(err).toMatchObject({ category: 'auth', transient: false, status: 400 });
    expect(isFallbackEligible(err)).toBe(false);
  });

  it('a network failure is retryable', async () => {
    const { m } = gemini(() => Promise.reject(new TypeError('fetch failed')));
    const err = await failure(m.complete(REQ));
    expect(err).toMatchObject({ provider: 'gemini', category: 'network', transient: true });
    expect(isFallbackEligible(err)).toBe(true);
  });

  it('a timeout is retryable', async () => {
    // The stub never answers; only the adapter's timeout signal ends the call.
    const stalled = new GeminiChatModel({
      apiKey: 'k',
      model: 'gemini-test',
      timeoutMs: 50,
      baseUrl: 'http://gemini.test',
      fetch: (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            rej(init.signal?.reason as Error);
          });
        }),
    });
    const err = await failure(stalled.complete(REQ));
    expect(err).toMatchObject({ category: 'timeout', transient: true });
    expect(isFallbackEligible(err)).toBe(true);
  });

  it("the caller's abort is rethrown as is (never turned into a provider error)", async () => {
    const ac = new AbortController();
    const reason = new Error('client went away');
    const { m } = gemini(() => {
      ac.abort(reason);
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    });
    await expect(m.complete(REQ, { signal: ac.signal })).rejects.toBe(reason);
  });
});

// ---------------------------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------------------------

function openaiReply(
  message: Record<string, unknown>,
  finish_reason = 'stop',
  model = 'gpt-4o-mini-2024-07-18',
) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [
      { index: 0, message: { role: 'assistant', refusal: null, ...message }, finish_reason },
    ],
  };
}

function openai(respond: Parameters<typeof recordingFetch>[0], timeoutMs = 5000) {
  const { fetch, calls } = recordingFetch(respond);
  const m = new OpenAiChatModel({
    apiKey: 'test-openai-key',
    model: 'gpt-test',
    timeoutMs,
    baseURL: 'http://openai.test/v1',
    fetch,
  });
  return { m, calls };
}

describe('OpenAI adapter', () => {
  it('sends system + user messages, max_completion_tokens and a strict JSON schema', async () => {
    const { m, calls } = openai(() => json(openaiReply({ content: '{"ok":true}' })));
    const out = await m.complete(REQ);
    expect(out).toEqual({
      text: '{"ok":true}',
      stopReason: 'end_turn',
      model: 'gpt-4o-mini-2024-07-18',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://openai.test/v1/chat/completions');
    expect(calls[0]?.headers.authorization).toBe('Bearer test-openai-key');
    expect(calls[0]?.body).toEqual({
      model: 'gpt-test',
      messages: [
        { role: 'system', content: 'SYSTEM PROMPT' },
        { role: 'user', content: 'USER MESSAGE' },
      ],
      max_completion_tokens: 777,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'answer', strict: true, schema: SCHEMA },
      },
    });
  });

  it('plain-text operations send no response_format', async () => {
    const { m, calls } = openai(() => json(openaiReply({ content: 'q' })));
    await m.complete(PLAIN);
    expect(calls[0]?.body).not.toHaveProperty('response_format');
  });

  it('maps finish reasons and refusals', async () => {
    const cases: [unknown, string, string][] = [
      [openaiReply({ content: 'a' }), 'a', 'end_turn'],
      [openaiReply({ content: '{"ok":' }, 'length'), '{"ok":', 'max_tokens'],
      [openaiReply({ content: null }, 'content_filter'), '', 'refusal'],
      [openaiReply({ content: null, refusal: "I can't help with that." }), '', 'refusal'],
      [openaiReply({ content: 'x' }, 'tool_calls'), 'x', 'other'],
    ];
    for (const [body, text, stopReason] of cases) {
      const { m } = openai(() => json(body));
      expect(await m.complete(REQ)).toMatchObject({ text, stopReason });
    }
  });

  it.each([
    [429, 'rate_limited', true],
    [500, 'server_error', true],
    [401, 'auth', false],
    [404, 'client_error', false],
    [400, 'rejected_input', false],
  ])('HTTP %i: category %s, transient %s; never retried', async (status, cat, transient) => {
    const { m, calls } = openai(() =>
      json({ error: { message: 'provider text', type: 'x' } }, status),
    );
    const err = await failure(m.complete(REQ));
    expect(err).toMatchObject({ provider: 'openai', status, category: cat, transient });
    expect(err.message).not.toContain('provider text');
    expect(calls).toHaveLength(1);
  });

  it('network failures and timeouts are classified', async () => {
    const { m } = openai(() => Promise.reject(new TypeError('fetch failed')));
    expect(await failure(m.complete(REQ))).toMatchObject({ category: 'network', transient: true });
    const slow = new OpenAiChatModel({
      apiKey: 'k',
      model: 'gpt-test',
      timeoutMs: 50,
      baseURL: 'http://openai.test/v1',
      fetch: (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            rej(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    expect(await failure(slow.complete(REQ))).toMatchObject({
      category: 'timeout',
      transient: true,
    });
  });

  it("the caller's abort is rethrown as is", async () => {
    const ac = new AbortController();
    const reason = new Error('client went away');
    const { m } = openai(() => {
      ac.abort(reason);
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    });
    await expect(m.complete(REQ, { signal: ac.signal })).rejects.toBe(reason);
  });
});

// ---------------------------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------------------------

function anthropicReply(
  content: unknown[],
  stop_reason: string | null = 'end_turn',
  model = 'claude-test-20990101',
) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
}

function anthropic(respond: Parameters<typeof recordingFetch>[0], timeoutMs = 5000) {
  const { fetch, calls } = recordingFetch(respond);
  const m = new AnthropicChatModel({
    apiKey: 'test-anthropic-key',
    model: 'claude-test',
    timeoutMs,
    baseURL: 'http://anthropic.test',
    fetch,
  });
  return { m, calls };
}

describe('Anthropic adapter', () => {
  it('sends the system prompt, one user message, max_tokens and a JSON-schema output format', async () => {
    const { m, calls } = anthropic(() =>
      json(anthropicReply([{ type: 'text', text: '{"ok":true}' }])),
    );
    const out = await m.complete(REQ);
    expect(out).toEqual({
      text: '{"ok":true}',
      stopReason: 'end_turn',
      model: 'claude-test-20990101',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://anthropic.test/v1/messages');
    // The configured key, sent by the SDK as a bearer token (never a key from elsewhere).
    expect(calls[0]?.headers.authorization).toBe('Bearer test-anthropic-key');
    expect(calls[0]?.body).toEqual({
      model: 'claude-test',
      max_tokens: 777,
      system: 'SYSTEM PROMPT',
      messages: [{ role: 'user', content: 'USER MESSAGE' }],
      output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    });
  });

  it('plain-text operations send no output format, and no thinking or sampling settings', async () => {
    const { m, calls } = anthropic(() => json(anthropicReply([{ type: 'text', text: 'q' }])));
    await m.complete(PLAIN);
    expect(calls[0]?.body).not.toHaveProperty('output_config');
    expect(calls[0]?.body).not.toHaveProperty('thinking');
    expect(calls[0]?.body).not.toHaveProperty('temperature');
  });

  it('reads text blocks only (thinking ignored) and maps stop reasons and refusals', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
    const cases: [unknown, string, string][] = [
      [
        anthropicReply([thinking, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }]),
        'ab',
        'end_turn',
      ],
      [anthropicReply([{ type: 'text', text: '{"ok":' }], 'max_tokens'), '{"ok":', 'max_tokens'],
      [
        anthropicReply([{ type: 'text', text: 'x' }], 'model_context_window_exceeded'),
        'x',
        'max_tokens',
      ],
      [anthropicReply([{ type: 'text', text: 'partial' }], 'refusal'), '', 'refusal'],
      [anthropicReply([{ type: 'text', text: 'x' }], 'pause_turn'), 'x', 'other'],
      [anthropicReply([thinking], 'end_turn'), '', 'end_turn'],
    ];
    for (const [body, text, stopReason] of cases) {
      const { m } = anthropic(() => json(body));
      expect(await m.complete(REQ)).toMatchObject({ text, stopReason });
    }
  });

  it.each([
    [429, 'rate_limited', true],
    [500, 'server_error', true],
    [529, 'server_error', true],
    [401, 'auth', false],
    [403, 'auth', false],
    [404, 'client_error', false],
    [400, 'rejected_input', false],
  ])('HTTP %i: category %s, transient %s; never retried', async (status, cat, transient) => {
    const { m, calls } = anthropic(() =>
      json({ type: 'error', error: { type: 'x', message: 'provider text' } }, status),
    );
    const err = await failure(m.complete(REQ));
    expect(err).toMatchObject({ provider: 'anthropic', status, category: cat, transient });
    expect(err.message).not.toContain('provider text');
    expect(isFallbackEligible(err)).toBe(transient);
    expect(calls).toHaveLength(1);
  });

  it('network failures and timeouts are classified as retryable', async () => {
    const { m } = anthropic(() => Promise.reject(new TypeError('fetch failed')));
    expect(await failure(m.complete(REQ))).toMatchObject({ category: 'network', transient: true });
    const slow = new AnthropicChatModel({
      apiKey: 'k',
      model: 'claude-test',
      timeoutMs: 50,
      baseURL: 'http://anthropic.test',
      fetch: (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            rej(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    expect(await failure(slow.complete(REQ))).toMatchObject({
      category: 'timeout',
      transient: true,
    });
  });

  it("the caller's abort is rethrown as is", async () => {
    const ac = new AbortController();
    const reason = new Error('client went away');
    const { m } = anthropic(() => {
      ac.abort(reason);
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    });
    await expect(m.complete(REQ, { signal: ac.signal })).rejects.toBe(reason);
  });

  it('a large output limit is sent as is (the SDK does not refuse it as non-streaming)', async () => {
    const { m, calls } = anthropic(() => json(anthropicReply([{ type: 'text', text: 'q' }])));
    await m.complete({ ...PLAIN, maxOutputTokens: 64_000 });
    expect(calls[0]?.body).toMatchObject({ max_tokens: 64_000 });
  });
});
