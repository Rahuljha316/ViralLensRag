// Error-logging privacy regression tests. Each test plants sentinel strings where an unsafe log
// path would pick them up (questions, passages, provider response bodies, SQL values, API keys,
// raw error messages and causes) and asserts that the captured log output contains none of them,
// while still carrying the metadata needed for debugging.
import { Writable } from 'node:stream';
import { GoogleGenAI } from '@google/genai';
import express from 'express';
import OpenAI from 'openai';
import type pg from 'pg';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { errorHandler } from '../../src/http/errorHandler.js';
import { createLogger } from '../../src/logger.js';
import { safeError } from '../../src/logging/safeError.js';
import { VoyageEmbeddingProvider } from '../../src/providers/embedding/voyage.js';
import { ContractLlmProvider } from '../../src/providers/llm/contract.js';
import { FallbackLlmProvider } from '../../src/providers/llm/fallback.js';
import { GeminiChatModel, toGeminiLlmError } from '../../src/providers/llm/gemini.js';
import { OpenAiChatModel, toOpenAiLlmError } from '../../src/providers/llm/openai.js';
import { ANSWER_SYSTEM_PROMPT } from '../../src/providers/llm/prompts.js';
import { FakeLlm, MODEL, seedDocument, vectorAt } from '../helpers/chat.js';
import { runtimePool } from '../helpers/db.js';
import { APP_ORIGIN, signup, testConfig, type TestUser } from '../helpers/http.js';
import { FakeEmbedder, fakeVector } from '../helpers/ingestion.js';

const S = {
  question: 'SENTINEL-QUESTION-71c3',
  doc: 'SENTINEL-PASSAGE-0b9e',
  answer: 'SENTINEL-ANSWER-d415',
  body: 'SENTINEL-REQUEST-BODY-6f20',
  providerText: 'SENTINEL-PROVIDER-TEXT-3a88',
  sql: 'SENTINEL-SQL-VALUE-55e1',
  internal: 'SENTINEL-INTERNAL-MESSAGE-c07d',
  geminiKey: 'AIza-SENTINEL-GEMINI-KEY-9f31',
  openaiKey: 'sk-SENTINEL-OPENAI-KEY-4e02',
  voyageKey: 'pa-SENTINEL-VOYAGE-KEY-2d7a',
};
/** A distinctive fragment of the fixed system prompt (prompts are content too). */
const PROMPT_FRAGMENT = ANSWER_SYSTEM_PROMPT.slice(0, 60);
const ALL = [...Object.values(S), PROMPT_FRAGMENT];

function expectClean(text: string): void {
  for (const secret of ALL) expect(text).not.toContain(secret);
}

function capture(): { logger: ReturnType<typeof createLogger>; text: () => string } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { logger: createLogger('trace', stream), text: () => lines.join('') };
}

/** Anything written to stderr/console outside the logger (Express's default handler does). */
function captureConsole(): () => string {
  const out: string[] = [];
  const record = (...args: unknown[]): void => {
    out.push(
      args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' '),
    );
  };
  vi.spyOn(console, 'error').mockImplementation(record);
  vi.spyOn(console, 'warn').mockImplementation(record);
  vi.spyOn(console, 'log').mockImplementation(record);
  return () => out.join('\n');
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** A fetch that fails the way providers do: echoing the request (prompt, input) in the body. */
function echoingFetch(status: number): typeof fetch {
  return (_url: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `${S.providerText}: rejected request ${typeof init?.body === 'string' ? init.body : ''}`,
          },
        }),
        {
          status,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req_011SafeId' },
        },
      ),
    );
}

async function rawGeminiError(status: number): Promise<Error> {
  const client = new GoogleGenAI({
    apiKey: S.geminiKey,
    httpOptions: {
      baseUrl: 'http://gemini.test',
      retryOptions: { attempts: 1 },
      fetch: echoingFetch(status),
    },
  });
  try {
    await client.models.generateContent({
      model: 'gemini-test',
      contents: `${S.question} ${S.doc}`,
    });
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the SDK call to fail');
}

async function rawOpenAiError(status: number): Promise<Error> {
  const client = new OpenAI({
    apiKey: S.openaiKey,
    baseURL: 'http://openai.test/v1',
    maxRetries: 0,
    fetch: echoingFetch(status),
  });
  try {
    await client.chat.completions.create({
      model: 'gpt-test',
      messages: [{ role: 'user', content: `${S.question} ${S.doc}` }],
    });
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the SDK call to fail');
}

describe('safeError', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = runtimePool(2);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('keeps SQLSTATE and schema identifiers from a real PostgreSQL error, not the quoted value', async () => {
    const err = await pool.query('SELECT $1::uuid', [S.sql]).catch((e: unknown) => e);
    // The driver's own message does quote the value: that is what must not be logged.
    expect((err as Error).message).toContain(S.sql);
    const info = safeError(err);
    expect(info).toMatchObject({ category: 'database', code: '22P02' });
    expect(info.message).toBeUndefined();
    expectClean(JSON.stringify(info));
  });

  it('drops detail, where, hint and parameters from pg-shaped errors', () => {
    const err = Object.assign(new Error(`duplicate key value ${S.sql}`), {
      code: '23505',
      severity: 'ERROR',
      routine: '_bt_check_unique',
      constraint: 'users_email_key',
      table: 'users',
      detail: `Key (email)=(${S.sql}) already exists.`,
      where: S.sql,
      hint: S.sql,
      parameters: [S.sql],
    });
    const info = safeError(err);
    expect(info).toMatchObject({
      category: 'database',
      code: '23505',
      db: { routine: '_bt_check_unique', constraint: 'users_email_key', table: 'users' },
    });
    expectClean(JSON.stringify(info));
  });

  it('summarises raw Gemini and OpenAI SDK errors without their message, body or headers', async () => {
    for (const raw of [await rawGeminiError(400), await rawOpenAiError(400)]) {
      expect(raw.message).toContain(S.providerText);
      const info = safeError(raw);
      expect(info.status).toBe(400);
      expect(info.stack).toMatch(/^at /);
      expectClean(JSON.stringify(info));
    }
  });

  it('maps SDK errors to provider metadata: provider, status, category, request id', async () => {
    const gemini = safeError(toGeminiLlmError(await rawGeminiError(429), false));
    expect(gemini).toMatchObject({
      type: 'LlmError',
      category: 'provider',
      provider: 'gemini',
      status: 429,
      providerCategory: 'rate_limited',
      transient: true,
      message: 'model provider returned HTTP 429',
    });
    expectClean(JSON.stringify(gemini));
    const openai = safeError(toOpenAiLlmError(await rawOpenAiError(429)));
    expect(openai).toMatchObject({
      type: 'LlmError',
      category: 'provider',
      provider: 'openai',
      status: 429,
      providerCategory: 'rate_limited',
      transient: true,
      requestId: 'req_011SafeId',
      message: 'model provider returned HTTP 429',
    });
    expectClean(JSON.stringify(openai));
  });

  it('never includes messages of unknown errors, causes, aggregates or thrown non-errors', () => {
    let parseError: unknown;
    try {
      JSON.parse(`{"question": "${S.question}`);
    } catch (e) {
      parseError = e;
    }
    const cases: unknown[] = [
      new Error(S.internal),
      new TypeError(`cannot read ${S.doc}`),
      parseError,
      new Error('wrapper', { cause: new Error(S.internal, { cause: S.body }) }),
      new AggregateError([new Error(S.doc)], S.internal),
      S.body,
      { message: S.internal, body: S.body },
      Object.assign(new Error(S.internal), {
        request: { body: S.body, headers: { 'x-goog-api-key': S.geminiKey } },
        response: { data: S.providerText },
        config: { apiKey: S.voyageKey },
      }),
    ];
    for (const c of cases) {
      const info = safeError(c);
      expect(info.category).toBeDefined();
      expect(info.message).toBeUndefined();
      expectClean(JSON.stringify(info));
    }
    const chained = safeError(cases[3]);
    expect(chained.cause?.type).toBe('Error');
    expect(chained.cause?.cause?.type).toBe('string');
  });

  it('is idempotent and unwraps the std-serialized form pino-http passes', () => {
    const err = new Error(S.internal);
    const once = safeError(err);
    expect(safeError(once)).toBe(once);
    const std = pino.stdSerializers.err(err);
    expectClean(JSON.stringify(safeError(std)));
    expect(safeError(std).stack).toBe(once.stack);
  });

  it('the logger serializes `err` safely and redacts content-named fields', () => {
    const { logger, text } = capture();
    logger.error({ err: new Error(S.internal, { cause: new Error(S.doc) }) }, 'raw err logged');
    logger.error(new Error(S.internal), 'error as first argument');
    logger.info(
      {
        question: S.question,
        answer: S.answer,
        nested: { content: S.doc, prompt: PROMPT_FRAGMENT, apiKey: S.geminiKey },
        headers: { authorization: `Bearer ${S.voyageKey}` },
        body: S.body,
      },
      'content fields',
    );
    const out = text();
    expect(out).toContain('raw err logged');
    expect(out).toContain('error as first argument');
    expectClean(out);
  });
});

describe('HTTP error paths', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = runtimePool(6);
  });
  afterAll(async () => {
    await pool.end();
  });

  const near = (q: string): number[] => vectorAt(fakeVector(q), fakeVector('n'), 0.9);

  function ask(app: express.Express, user: TestUser, question: string) {
    return request(app)
      .post('/api/conversations')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .send({ question });
  }

  async function seed(app: express.Express): Promise<TestUser> {
    const user = await signup(app);
    await seedDocument(pool, user.id, {
      title: 'Handbook',
      chunks: [{ blocks: [`${S.doc} refunds take thirty days.`], vector: near(S.question) }],
    });
    return user;
  }

  it('Gemini and OpenAI fallback both failing, echoing the prompt: 503, fixed body, safe metadata', async () => {
    const { logger, text } = capture();
    const consoleOut = captureConsole();
    const limits = { maxOutputTokens: 1000 };
    const llm = new FallbackLlmProvider(
      new ContractLlmProvider(
        new GeminiChatModel({
          apiKey: S.geminiKey,
          model: 'gemini-test',
          timeoutMs: 5000,
          baseUrl: 'http://gemini.test',
          fetch: echoingFetch(503),
        }),
        limits,
      ),
      new ContractLlmProvider(
        new OpenAiChatModel({
          apiKey: S.openaiKey,
          model: 'gpt-test',
          timeoutMs: 5000,
          baseURL: 'http://openai.test/v1',
          fetch: echoingFetch(500),
        }),
        limits,
      ),
      logger,
    );
    const { app } = createApp({
      pool,
      config: testConfig(),
      logger,
      embedder: new FakeEmbedder(MODEL),
      llm,
    });
    const user = await seed(app);
    const res = await ask(app, user, S.question);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: {
        code: 'provider_unavailable',
        message:
          'The answering service is temporarily unavailable. Your question was not saved; please try again.',
      },
    });
    expectClean(JSON.stringify(res.body));

    const out = text();
    expect(out).toContain('provider unavailable; nothing saved');
    expect(out).toContain('"stage":"generation"');
    // The policy's own log lines: which providers were tried, the fallback flag, categories.
    expect(out).toContain('llm call failed on primary and fallback providers');
    expect(out).toContain('"primary":"gemini"');
    expect(out).toContain('"primaryStatus":503');
    expect(out).toContain('"fallbackUsed":true');
    // The error the chat route logs is the fallback's.
    expect(out).toContain('"provider":"openai"');
    expect(out).toContain('"status":500');
    expect(out).toContain('"providerCategory":"server_error"');
    expect(out).toContain('"requestId":"req_011SafeId"');
    expectClean(out);
    expectClean(consoleOut());
  });

  it('Voyage failure echoing the query: safe provider metadata, no query or key', async () => {
    const { logger, text } = capture();
    const consoleOut = captureConsole();
    const embedder = new VoyageEmbeddingProvider({
      apiKey: S.voyageKey,
      model: MODEL,
      dimensions: 1024,
      baseUrl: 'http://voyage.test/v1',
      maxAttempts: 1,
      fetch: echoingFetch(401),
    });
    const { app } = createApp({ pool, config: testConfig(), logger, embedder, llm: new FakeLlm() });
    // A searchable document, so the question reaches query embedding.
    const user = await seed(app);
    const res = await ask(app, user, S.question);
    expect(res.status).toBe(503);
    expectClean(JSON.stringify(res.body));

    const out = text();
    expect(out).toContain('"stage":"embedding"');
    expect(out).toContain('"provider":"voyage"');
    expect(out).toContain('"status":401');
    expect(out).toContain('"providerCategory":"auth"');
    expectClean(out);
    expectClean(consoleOut());
  });

  it('unexpected errors quoting content: generic 500, stack frames logged, no message', async () => {
    const { logger, text } = capture();
    const consoleOut = captureConsole();
    const llm = new FakeLlm();
    const { app } = createApp({
      pool,
      config: testConfig(),
      logger,
      embedder: new FakeEmbedder(MODEL),
      llm,
    });
    const user = await seed(app);

    llm.onGenerate = (call) =>
      Promise.reject(
        new TypeError(
          `${S.internal} while handling ${call.question} ${call.passages[0]?.blocks[0]}`,
        ),
      );
    const res = await ask(app, user, S.question);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'internal_error', message: 'Something went wrong.' },
    });

    // A raw SDK error that escaped its adapter: its 5xx is a generic 500, its 4xx a generic 400
    // (the existing mapping for errors carrying a 4xx status); both logged as safe summaries.
    for (const [providerStatus, expected] of [
      [500, 500],
      [400, 400],
    ] as const) {
      const raw = await rawOpenAiError(providerStatus);
      llm.onGenerate = () => Promise.reject(raw);
      const r = await ask(app, user, S.question);
      expect(r.status).toBe(expected);
      expectClean(JSON.stringify(r.body));
    }

    const out = text();
    expect(out).toContain('unhandled error');
    expect(out).toContain('"type":"TypeError"');
    expect(out).toContain('"category":"internal"');
    expect(out).toMatch(/"stack":"at /);
    expect(out).toContain('request rejected with 4xx');
    expect(out).toContain('"status":400');
    // pino-http's own request log for the 500 carries the request id and path, not the body.
    expect(out).toContain('request errored');
    expect(out).toContain('"path":"/api/conversations"');
    expectClean(out);
    expectClean(consoleOut());
  });

  it('request bodies never reach the logs, even when they fail to parse', async () => {
    const { logger, text } = capture();
    const { app } = createApp({ pool, config: testConfig(), logger });
    const res = await request(app)
      .post('/api/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send(`{"email": "${S.body}", "password": "${S.geminiKey}"`);
    expect(res.status).toBe(400);
    expect((res.body as { error: { message: string } }).error.message).toBe('Malformed JSON body.');
    const ok = await request(app)
      .post('/api/auth/login')
      .set('Origin', APP_ORIGIN)
      .send({ email: `${S.body}@example.com`, password: S.geminiKey });
    expect(ok.status).toBeGreaterThanOrEqual(400);
    expectClean(JSON.stringify(res.body) + JSON.stringify(ok.body));
    expectClean(text());
  });

  it('errors after the response started are logged safely and not printed by Express', async () => {
    const { logger, text } = capture();
    const consoleOut = captureConsole();
    const probe = express();
    probe.get('/partial', (_req, res, next) => {
      res.status(200).write('partial');
      next(new Error(`${S.internal} ${S.doc}`));
    });
    probe.use(errorHandler(logger));
    await request(probe)
      .get('/partial')
      .catch(() => undefined);
    const out = text();
    expect(out).toContain('error after response started; connection closed');
    expectClean(out);
    expectClean(consoleOut());
  });
});
