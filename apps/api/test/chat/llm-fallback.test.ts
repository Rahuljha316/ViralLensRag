// Provider migration: the primary/fallback policy. Gemini is primary for EVERY operation;
// OpenAI is called only after a retryable Gemini failure, once, and never when Gemini succeeds.
// Uses scripted endpoints (no SDK) for the policy matrix and the real factory with a stubbed
// global fetch to prove the production wiring.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderErrorCategory } from '../../src/providers/errors.js';
import { ContractLlmProvider, type LlmOperation } from '../../src/providers/llm/contract.js';
import { FallbackLlmProvider } from '../../src/providers/llm/fallback.js';
import { createLlmProvider, llmSelection } from '../../src/providers/llm/index.js';
import { LlmError, type LlmProvider, type Passage } from '../../src/providers/llm/types.js';
import { chatEnvSchema, parseEnv } from '../../src/config/env.js';
import { ScriptedChatModel, memoryLogger, ok, providerError } from '../helpers/llm.js';

const PASSAGES: Passage[] = [
  { source: 'chunk:a', title: 'Handbook · v1 · p.1', blocks: ['Refunds take 30 days.'] },
];
const ANSWER = JSON.stringify({
  status: 'ANSWERED',
  answer: [
    { text: 'Refunds take 30 days.', citations: [{ passage: 1, first_block: 0, last_block: 0 }] },
  ],
  missing: [],
});
const VERDICTS = '{"verdicts":[{"id":1,"label":"supported"}]}';

const OPERATIONS: LlmOperation[] = ['rewrite', 'answer', 'support'];

/** Calls one operation through the provider. */
function invoke(llm: LlmProvider, op: LlmOperation, signal?: AbortSignal) {
  const opts = signal ? { signal } : {};
  if (op === 'rewrite') return llm.rewriteQuery({ history: [], question: 'q' }, opts);
  if (op === 'answer') {
    return llm.generateAnswer({ passages: PASSAGES, question: 'q', standaloneQuery: null }, opts);
  }
  return llm.checkSupport(
    { question: 'q', claims: [{ id: 1, text: 'Refunds take 30 days.', evidence: [] }] },
    opts,
  );
}

function succeeding(provider: string): ScriptedChatModel {
  const m = new ScriptedChatModel(provider, `${provider}-model`);
  m.handlers = {
    rewrite: () => ok('standalone query', `${provider}-model`),
    answer: () => ok(ANSWER, `${provider}-model`),
    support: () => ok(VERDICTS, `${provider}-model`),
  };
  return m;
}

function failing(provider: string, err: () => Error): ScriptedChatModel {
  const m = new ScriptedChatModel(provider, `${provider}-model`);
  m.handlers = {
    rewrite: () => Promise.reject(err()),
    answer: () => Promise.reject(err()),
    support: () => Promise.reject(err()),
  };
  return m;
}

function setup(gemini: ScriptedChatModel, openai: ScriptedChatModel | null) {
  const { logger, lines } = memoryLogger();
  const limits = { maxOutputTokens: 1000 };
  const llm = new FallbackLlmProvider(
    new ContractLlmProvider(gemini, limits),
    openai ? new ContractLlmProvider(openai, limits) : null,
    logger,
  );
  return { llm, lines };
}

const RETRYABLE: [string, ProviderErrorCategory, number | undefined][] = [
  ['429 / quota exhausted', 'rate_limited', 429],
  ['timeout', 'timeout', undefined],
  ['network failure', 'network', undefined],
  ['HTTP 500', 'server_error', 500],
  ['HTTP 503 unavailable', 'server_error', 503],
];
const PERMANENT: [string, ProviderErrorCategory, number | undefined][] = [
  ['authentication (401)', 'auth', 401],
  ['invalid API key (400 API_KEY_INVALID)', 'auth', 400],
  ['permission (403)', 'auth', 403],
  ['invalid model (404)', 'client_error', 404],
  ['malformed / rejected request (400)', 'rejected_input', 400],
  ['unclassifiable error', 'unknown', undefined],
];

describe.each(OPERATIONS)('operation %s: one primary/fallback policy', (op) => {
  it('Gemini succeeds: OpenAI is never called', async () => {
    const gemini = succeeding('gemini');
    const openai = succeeding('openai');
    const { llm, lines } = setup(gemini, openai);
    const out = await invoke(llm, op);
    expect(out).toMatchObject({ provider: 'gemini', fallbackUsed: false });
    expect(gemini.calls).toHaveLength(1);
    expect(openai.calls).toHaveLength(0);
    expect(lines().find((l) => l.msg === 'llm call handled')).toMatchObject({
      operation: op,
      provider: 'gemini',
      model: 'gemini-model',
      fallbackUsed: false,
    });
  });

  it.each(RETRYABLE)(
    'Gemini %s: OpenAI is called once and its reply used',
    async (_n, cat, status) => {
      const gemini = failing('gemini', () => providerError('gemini', cat, status));
      const openai = succeeding('openai');
      const { llm, lines } = setup(gemini, openai);
      const out = await invoke(llm, op);
      expect(out).toMatchObject({ provider: 'openai', fallbackUsed: true });
      expect(gemini.calls).toHaveLength(1);
      expect(openai.calls).toHaveLength(1);
      // The fallback receives the identical request.
      expect(openai.calls[0]).toEqual(gemini.calls[0]);
      expect(lines().find((l) => l.msg === 'llm call handled by fallback provider')).toMatchObject({
        operation: op,
        primary: 'gemini',
        provider: 'openai',
        fallbackUsed: true,
        primaryCategory: cat,
      });
    },
  );

  it.each(PERMANENT)('Gemini %s: no fallback, the error is returned', async (_n, cat, status) => {
    const gemini = failing('gemini', () => providerError('gemini', cat, status));
    const openai = succeeding('openai');
    const { llm, lines } = setup(gemini, openai);
    const err = await invoke(llm, op).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err).toMatchObject({ provider: 'gemini', category: cat });
    expect(openai.calls).toHaveLength(0);
    expect(lines().find((l) => l.reason === 'not_retryable')).toMatchObject({
      operation: op,
      fallbackUsed: false,
      primaryCategory: cat,
    });
  });

  it('OpenAI fails too: its LlmError is returned (the chat route answers with the safe 503)', async () => {
    const gemini = failing('gemini', () => providerError('gemini', 'rate_limited', 429));
    const openai = failing('openai', () => providerError('openai', 'server_error', 500));
    const { llm, lines } = setup(gemini, openai);
    const err = await invoke(llm, op).catch((e: unknown) => e);
    expect(err).toMatchObject({ provider: 'openai', category: 'server_error' });
    expect(gemini.calls).toHaveLength(1);
    expect(openai.calls).toHaveLength(1);
    expect(lines().some((l) => l.msg === 'llm call failed on primary and fallback providers')).toBe(
      true,
    );
  });

  it('no OpenAI key: Gemini works normally, and a retryable failure is returned as is', async () => {
    const good = setup(succeeding('gemini'), null);
    expect(await invoke(good.llm, op)).toMatchObject({ provider: 'gemini', fallbackUsed: false });

    const bad = setup(
      failing('gemini', () => providerError('gemini', 'rate_limited', 429)),
      null,
    );
    const err = await invoke(bad.llm, op).catch((e: unknown) => e);
    expect(err).toMatchObject({ provider: 'gemini', category: 'rate_limited' });
    expect(bad.lines().find((l) => l.reason === 'no_fallback_configured')).toBeDefined();
  });

  it('a client abort never triggers the fallback', async () => {
    const ac = new AbortController();
    const gemini = new ScriptedChatModel('gemini', 'g');
    gemini.handlers[op] = () => {
      ac.abort(new Error('client gone'));
      return Promise.reject(providerError('gemini', 'network'));
    };
    const openai = succeeding('openai');
    const { llm } = setup(gemini, openai);
    await expect(invoke(llm, op, ac.signal)).rejects.toBeInstanceOf(Error);
    expect(openai.calls).toHaveLength(0);
  });

  it('a malformed or refused Gemini reply is not a provider failure: no fallback', async () => {
    const gemini = new ScriptedChatModel('gemini', 'g');
    gemini.handlers[op] = () => ok('this is not the contract');
    const openai = succeeding('openai');
    const { llm } = setup(gemini, openai);
    const out = await invoke(llm, op);
    expect(out).toMatchObject({ provider: 'gemini', fallbackUsed: false });
    expect(openai.calls).toHaveLength(0);

    gemini.handlers[op] = () => Promise.resolve({ text: '', stopReason: 'refusal', model: 'g' });
    expect(await invoke(llm, op)).toMatchObject({ stopReason: 'refusal', provider: 'gemini' });
    expect(openai.calls).toHaveLength(0);
  });
});

describe('fallback replies are parsed by the same contract', () => {
  it('a malformed OpenAI reply after a fallback is reported as unusable, never trusted', async () => {
    const gemini = failing('gemini', () => providerError('gemini', 'server_error', 503));
    const openai = new ScriptedChatModel('openai', 'o');
    openai.handlers = {
      rewrite: () => ok(''),
      answer: () => ok('{"status":"ANSWERED"}'),
      support: () => ok('{"verdicts":"all supported"}'),
    };
    const { llm } = setup(gemini, openai);
    expect((await invoke(llm, 'rewrite')) as { text: unknown }).toMatchObject({ text: null });
    expect(await invoke(llm, 'answer')).toMatchObject({ segments: [], fallbackUsed: true });
    expect(await invoke(llm, 'support')).toMatchObject({ verdicts: null, fallbackUsed: true });
  });

  it('logs carry operational metadata only: no prompts, passages, questions or answers', async () => {
    const gemini = failing('gemini', () => providerError('gemini', 'rate_limited', 429));
    const { llm, lines } = setup(gemini, succeeding('openai'));
    for (const op of OPERATIONS) await invoke(llm, op);
    const text = JSON.stringify(lines());
    for (const secret of ['Refunds take 30 days', 'standalone query', 'verdicts', 'Handbook']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('createLlmProvider: production wiring (stubbed global fetch)', () => {
  beforeEach(() => {
    // The Anthropic SDK honours ANTHROPIC_BASE_URL; these tests assert the real API hosts.
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const GEMINI = 'generativelanguage.googleapis.com';
  const OPENAI = 'api.openai.com';
  const ANTHROPIC = 'api.anthropic.com';

  const geminiOk = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'q' }] }, finishReason: 'STOP' }],
  };
  const openaiOk = {
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: 'gpt-4o-mini',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'q', refusal: null },
        finish_reason: 'stop',
      },
    ],
  };
  const anthropicOk = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: 'q' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const OK: Record<string, unknown> = {
    [GEMINI]: geminiOk,
    [OPENAI]: openaiOk,
    [ANTHROPIC]: anthropicOk,
  };

  /** Every host answers 200 except those given a status. Records the hosts called, in order. */
  function stubFetch(statuses: Record<string, number> = {}): string[] {
    const hosts: string[] = [];
    vi.stubGlobal('fetch', (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url,
      );
      hosts.push(url.host);
      const status = statuses[url.host] ?? 200;
      const body =
        status === 200
          ? OK[url.host]
          : { error: { code: status, message: 'x', status: 'RESOURCE_EXHAUSTED', type: 'x' } };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return hosts;
  }

  const env = (extra: Record<string, string> = {}) =>
    parseEnv(chatEnvSchema, { VOYAGE_API_KEY: 'v', GEMINI_API_KEY: 'g', ...extra });

  it('default: Gemini only; other keys in the environment are never used', async () => {
    const hosts = stubFetch();
    const llm = createLlmProvider(
      env({ OPENAI_API_KEY: 'o', ANTHROPIC_API_KEY: 'a' }),
      memoryLogger().logger,
    );
    expect(llm.model).toBe('gemini-3.5-flash-lite');
    const out = await llm.rewriteQuery({ history: [], question: 'q' });
    expect(out).toMatchObject({ provider: 'gemini', fallbackUsed: false });
    expect(hosts).toEqual([GEMINI]);
  });

  it.each([
    ['openai', { OPENAI_API_KEY: 'o' }, OPENAI, 'gpt-4o-mini'],
    ['anthropic', { ANTHROPIC_API_KEY: 'a' }, ANTHROPIC, 'claude-opus-5-5'],
  ])(
    'LLM_PROVIDER=%s handles every operation, with no Gemini key at all',
    async (provider, key, host, model) => {
      const hosts = stubFetch();
      const llm = createLlmProvider(
        parseEnv(chatEnvSchema, { VOYAGE_API_KEY: 'v', LLM_PROVIDER: provider, ...key }),
        memoryLogger().logger,
      );
      expect(llm.model).toBe(model);
      const out = await llm.rewriteQuery({ history: [], question: 'q' });
      expect(out).toMatchObject({ provider, fallbackUsed: false });
      expect(hosts).toEqual([host]);
    },
  );

  it('a key alone does not create a fallback: Gemini 429 is returned after one call', async () => {
    const hosts = stubFetch({ [GEMINI]: 429 });
    const llm = createLlmProvider(env({ OPENAI_API_KEY: 'o' }), memoryLogger().logger);
    await expect(llm.rewriteQuery({ history: [], question: 'q' })).rejects.toMatchObject({
      provider: 'gemini',
      category: 'rate_limited',
    });
    expect(hosts).toEqual([GEMINI]);
  });

  it('explicit OpenAI fallback: Gemini first, never OpenAI when Gemini succeeds', async () => {
    const hosts = stubFetch();
    const llm = createLlmProvider(
      env({ OPENAI_API_KEY: 'o', LLM_FALLBACK_PROVIDER: 'openai' }),
      memoryLogger().logger,
    );
    await llm.rewriteQuery({ history: [], question: 'q' });
    expect(hosts).toEqual([GEMINI]);
  });

  it('explicit OpenAI fallback, Gemini 429: one Gemini call, then one OpenAI call (no SDK retries)', async () => {
    const hosts = stubFetch({ [GEMINI]: 429 });
    const llm = createLlmProvider(
      env({ OPENAI_API_KEY: 'o', LLM_FALLBACK_PROVIDER: 'openai' }),
      memoryLogger().logger,
    );
    const out = await llm.rewriteQuery({ history: [], question: 'q' });
    expect(out).toMatchObject({ provider: 'openai', fallbackUsed: true });
    expect(hosts).toEqual([GEMINI, OPENAI]);
  });

  it('Claude primary with Gemini fallback: Anthropic 529 (overloaded) falls back once', async () => {
    const hosts = stubFetch({ [ANTHROPIC]: 529 });
    const llm = createLlmProvider(
      parseEnv(chatEnvSchema, {
        VOYAGE_API_KEY: 'v',
        LLM_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'a',
        LLM_FALLBACK_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'g',
      }),
      memoryLogger().logger,
    );
    const out = await llm.rewriteQuery({ history: [], question: 'q' });
    expect(out).toMatchObject({ provider: 'gemini', fallbackUsed: true });
    expect(hosts).toEqual([ANTHROPIC, GEMINI]);
  });

  it('Claude authentication failure (401) never falls back', async () => {
    const hosts = stubFetch({ [ANTHROPIC]: 401 });
    const llm = createLlmProvider(
      parseEnv(chatEnvSchema, {
        VOYAGE_API_KEY: 'v',
        LLM_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'a',
        LLM_FALLBACK_PROVIDER: 'openai',
        OPENAI_API_KEY: 'o',
      }),
      memoryLogger().logger,
    );
    await expect(llm.rewriteQuery({ history: [], question: 'q' })).rejects.toMatchObject({
      provider: 'anthropic',
      category: 'auth',
    });
    expect(hosts).toEqual([ANTHROPIC]);
  });

  it('llmSelection reports names and models only', () => {
    expect(llmSelection(env())).toEqual({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      fallback: null,
    });
    expect(
      llmSelection(env({ LLM_FALLBACK_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a-secret' })),
    ).toEqual({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      fallback: { provider: 'anthropic', model: 'claude-opus-5-5' },
    });
  });
});
