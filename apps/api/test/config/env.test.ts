import { isAbsolute, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EnvError,
  REPO_ROOT,
  workerEnvSchema,
  appEnvSchema,
  dbEnvSchema,
  httpEnvSchema,
  chatEnvSchema,
  LLM_PROVIDERS,
  parseEnv,
} from '../../src/config/env.js';
import { LLM_PROVIDER_NAMES } from '@app/shared';
import {
  DEFAULT_CHAT_CONFIG,
  appConfigFromEnv,
  chatConfigFromEnv,
} from '../../src/config/appConfig.js';

describe('parseEnv', () => {
  it('parses valid database URLs', () => {
    const env = parseEnv(dbEnvSchema, {
      DATABASE_URL_OWNER: 'postgres://o:p@127.0.0.1:5433/rag',
      DATABASE_URL_RUNTIME: 'postgresql://r:p@127.0.0.1:5433/rag',
    });
    expect(env.DATABASE_URL_RUNTIME).toBe('postgresql://r:p@127.0.0.1:5433/rag');
  });

  it('names missing and invalid variables without echoing any values', () => {
    const secret = 'https://user:super-secret@example.com/db';
    let error: unknown;
    try {
      parseEnv(dbEnvSchema, { DATABASE_URL_OWNER: secret, DATABASE_URL_RUNTIME: '' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EnvError);
    const message = (error as Error).message;
    expect(message).toContain('DATABASE_URL_OWNER');
    expect(message).toContain('DATABASE_URL_RUNTIME: is required');
    expect(message).not.toContain('super-secret');
  });

  it('applies defaults and coerces numbers for the app configuration', () => {
    const env = parseEnv(appEnvSchema, {
      DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag',
      VOYAGE_API_KEY: 'v',
      GEMINI_API_KEY: 'g',
      MAX_PAGES: '250',
    });
    expect(env).toMatchObject({
      NODE_ENV: 'development',
      EMBEDDING_MODEL: 'voyage-4',
      EMBEDDING_DIMENSIONS: 1024,
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      OPENAI_MODEL: 'gpt-4o-mini',
      MAX_PAGES: 250,
      MAX_FILE_BYTES: 52_428_800,
      MAX_STORAGE_BYTES_PER_USER: 524_288_000,
    });
  });

  it('requires provider keys for the app configuration', () => {
    expect(() =>
      parseEnv(appEnvSchema, { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag' }),
    ).toThrow(/VOYAGE_API_KEY: is required[\s\S]*GEMINI_API_KEY: is required/);
  });

  it('rejects an embedding dimension the schema was not built for', () => {
    expect(() =>
      parseEnv(appEnvSchema, {
        DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag',
        VOYAGE_API_KEY: 'v',
        GEMINI_API_KEY: 'g',
        EMBEDDING_DIMENSIONS: '512',
      }),
    ).toThrow(/EMBEDDING_DIMENSIONS/);
  });
});

describe('httpEnvSchema (API server, M1)', () => {
  const base = { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag' };

  it('needs no provider keys and applies defaults', () => {
    const env = parseEnv(httpEnvSchema, base);
    expect(env).toMatchObject({
      API_PORT: 4000,
      API_HOST: '127.0.0.1',
      APP_ORIGINS: ['http://localhost:3000'],
      TRUST_PROXY: 'loopback',
      SESSION_TTL_HOURS: 168,
    });
    expect(appConfigFromEnv(env).secureCookies).toBe(false);
  });

  it('normalises origins and turns on secure cookies in production', () => {
    const env = parseEnv(httpEnvSchema, {
      ...base,
      NODE_ENV: 'production',
      APP_ORIGINS: 'https://app.example.com/, http://localhost:3000',
      TRUST_PROXY: '1',
    });
    expect(env.APP_ORIGINS).toEqual(['https://app.example.com', 'http://localhost:3000']);
    const config = appConfigFromEnv(env);
    expect(config.secureCookies).toBe(true);
    expect(config.trustProxy).toBe(1);
  });

  it('rejects origins with a path and session TTLs beyond the database cap', () => {
    expect(() =>
      parseEnv(httpEnvSchema, { ...base, APP_ORIGINS: 'https://app.example.com/login' }),
    ).toThrow(/APP_ORIGINS/);
    expect(() => parseEnv(httpEnvSchema, { ...base, SESSION_TTL_HOURS: '721' })).toThrow(
      /SESSION_TTL_HOURS/,
    );
  });
});

describe('upload, storage and worker settings (M2)', () => {
  // The worker also needs a Voyage key (M3); the HTTP schema ignores it.
  const base = { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag', VOYAGE_API_KEY: 'v' };

  it('defaults to the PLAN.md §9 limits and a storage dir under the repository root', () => {
    const env = parseEnv(httpEnvSchema, base);
    expect(env.STORAGE_DIR).toBe(resolve(join(REPO_ROOT, 'storage')));
    expect(appConfigFromEnv(env).uploads).toEqual({
      maxFileBytes: 50 * 1024 * 1024,
      maxDocumentsPerUser: 50,
      maxStorageBytesPerUser: 500 * 1024 * 1024,
      uploadRateLimitPerHour: 30,
      transactionTimeoutMs: 60_000,
    });
  });

  it('resolves a relative STORAGE_DIR against the repository root, keeps an absolute one', () => {
    expect(parseEnv(httpEnvSchema, { ...base, STORAGE_DIR: 'data/files' }).STORAGE_DIR).toBe(
      resolve(REPO_ROOT, 'data/files'),
    );
    const abs = resolve('/srv/rag-files');
    const env = parseEnv(workerEnvSchema, { ...base, STORAGE_DIR: abs });
    expect(isAbsolute(env.STORAGE_DIR)).toBe(true);
    expect(env.STORAGE_DIR).toBe(abs);
  });

  it('the API and the worker agree on the storage dir', () => {
    const env = { ...base, STORAGE_DIR: './storage' };
    expect(parseEnv(workerEnvSchema, env).STORAGE_DIR).toBe(
      parseEnv(httpEnvSchema, env).STORAGE_DIR,
    );
  });

  it('worker: grace period defaults to 60 minutes; invalid limits are rejected', () => {
    expect(parseEnv(workerEnvSchema, base).ORPHAN_GRACE_MINUTES).toBe(60);
    expect(() => parseEnv(workerEnvSchema, { ...base, ORPHAN_GRACE_MINUTES: '0' })).toThrow(
      /ORPHAN_GRACE_MINUTES/,
    );
    expect(() => parseEnv(httpEnvSchema, { ...base, MAX_FILE_BYTES: '-1' })).toThrow(
      /MAX_FILE_BYTES/,
    );
  });
});

describe('upload deadline vs orphan grace period (review fix 3)', () => {
  // The worker also needs a Voyage key (M3); the HTTP schema ignores it.
  const base = { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag', VOYAGE_API_KEY: 'v' };

  it('defaults: 60 s deadline, 60 min grace, in both processes', () => {
    for (const schema of [httpEnvSchema, workerEnvSchema]) {
      const env = parseEnv(schema, base);
      expect(env.UPLOAD_TRANSACTION_TIMEOUT_SECONDS).toBe(60);
      expect(env.ORPHAN_GRACE_MINUTES).toBe(60);
    }
  });

  it.each([httpEnvSchema, workerEnvSchema])(
    'both processes refuse a grace period under 10x the deadline',
    (schema) => {
      // 10 min grace = 600 s: allowed with a 60 s deadline, refused with 61 s.
      expect(() =>
        parseEnv(schema, {
          ...base,
          ORPHAN_GRACE_MINUTES: '10',
          UPLOAD_TRANSACTION_TIMEOUT_SECONDS: '60',
        }),
      ).not.toThrow();
      expect(() =>
        parseEnv(schema, {
          ...base,
          ORPHAN_GRACE_MINUTES: '10',
          UPLOAD_TRANSACTION_TIMEOUT_SECONDS: '61',
        }),
      ).toThrow(/ORPHAN_GRACE_MINUTES: must be at least 10x/);
    },
  );

  it('bounds the deadline itself', () => {
    expect(() =>
      parseEnv(httpEnvSchema, { ...base, UPLOAD_TRANSACTION_TIMEOUT_SECONDS: '4' }),
    ).toThrow(/UPLOAD_TRANSACTION_TIMEOUT_SECONDS/);
    expect(() =>
      parseEnv(httpEnvSchema, {
        ...base,
        UPLOAD_TRANSACTION_TIMEOUT_SECONDS: '601',
        ORPHAN_GRACE_MINUTES: '1000',
      }),
    ).toThrow(/UPLOAD_TRANSACTION_TIMEOUT_SECONDS/);
  });

  it('the API config carries the deadline in milliseconds', () => {
    const env = parseEnv(httpEnvSchema, { ...base, UPLOAD_TRANSACTION_TIMEOUT_SECONDS: '30' });
    expect(appConfigFromEnv(env).uploads.transactionTimeoutMs).toBe(30_000);
  });
});

describe('worker ingestion settings (M3)', () => {
  const base = { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag', VOYAGE_API_KEY: 'v' };

  it('defaults: voyage-4 at 1024 dimensions, 500 pages, extraction limits', () => {
    const env = parseEnv(workerEnvSchema, base);
    expect(env).toMatchObject({
      EMBEDDING_PROVIDER: 'voyage',
      EMBEDDING_MODEL: 'voyage-4',
      EMBEDDING_DIMENSIONS: 1024,
      EMBEDDING_BATCH_SIZE: 128,
      MAX_PAGES: 500,
      MAX_FILE_BYTES: 50 * 1024 * 1024,
      EXTRACT_TIMEOUT_SECONDS: 180,
      EXTRACT_MAX_HEAP_MB: 1024,
    });
  });

  it('the worker refuses to start without a Voyage key, without printing values', () => {
    expect(() =>
      parseEnv(workerEnvSchema, { DATABASE_URL_RUNTIME: base.DATABASE_URL_RUNTIME }),
    ).toThrow(/VOYAGE_API_KEY: is required/);
  });

  it('rejects dimensions other than the column type and an unknown provider', () => {
    expect(() => parseEnv(workerEnvSchema, { ...base, EMBEDDING_DIMENSIONS: '512' })).toThrow(
      /EMBEDDING_DIMENSIONS/,
    );
    expect(() => parseEnv(workerEnvSchema, { ...base, EMBEDDING_PROVIDER: 'openai' })).toThrow(
      /EMBEDDING_PROVIDER/,
    );
    expect(() => parseEnv(workerEnvSchema, { ...base, EMBEDDING_BATCH_SIZE: '1001' })).toThrow(
      /EMBEDDING_BATCH_SIZE/,
    );
  });
});

describe('embedding rate limits (Voyage usage tier 0)', () => {
  const base = { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag', VOYAGE_API_KEY: 'v' };
  const chatBase = { VOYAGE_API_KEY: 'v', GEMINI_API_KEY: 'g' };

  it('default to tier 0 (3 requests, 10K tokens per minute) with headroom, in both processes', () => {
    const worker = parseEnv(workerEnvSchema, base);
    expect(worker).toMatchObject({
      EMBEDDING_RPM: 3,
      EMBEDDING_TPM: 9000,
      EMBEDDING_BATCH_MAX_TOKENS: 6000,
    });
    expect(worker.EMBEDDING_TPM).toBeLessThan(10_000);
    const chat = parseEnv(chatEnvSchema, chatBase);
    expect(chat).toMatchObject({ EMBEDDING_RPM: 3, EMBEDDING_TPM: 9000 });
  });

  it('can be raised for a higher usage tier', () => {
    const env = parseEnv(workerEnvSchema, {
      ...base,
      EMBEDDING_RPM: '2000',
      EMBEDDING_TPM: '3000000',
      EMBEDDING_BATCH_MAX_TOKENS: '100000',
    });
    expect(env).toMatchObject({ EMBEDDING_RPM: 2000, EMBEDDING_TPM: 3_000_000 });
  });

  it('refuses a batch that could never fit the document share of the token limit', () => {
    // 9000 TPM leaves 8000 for documents.
    expect(
      parseEnv(workerEnvSchema, { ...base, EMBEDDING_BATCH_MAX_TOKENS: '8000' }),
    ).toMatchObject({ EMBEDDING_BATCH_MAX_TOKENS: 8000 });
    expect(() =>
      parseEnv(workerEnvSchema, { ...base, EMBEDDING_BATCH_MAX_TOKENS: '8001' }),
    ).toThrow(/EMBEDDING_BATCH_MAX_TOKENS: must be at most 8000/);
    expect(() => parseEnv(workerEnvSchema, { ...base, EMBEDDING_RPM: '0' })).toThrow(
      /EMBEDDING_RPM/,
    );
  });
});

describe('chatEnvSchema (question answering, M4)', () => {
  const keys = { VOYAGE_API_KEY: 'v-key', GEMINI_API_KEY: 'g-key' };

  it('requires the Voyage and Gemini keys by default and never echoes values', () => {
    expect(() => parseEnv(chatEnvSchema, {})).toThrow(/VOYAGE_API_KEY: is required/);
    expect(() => parseEnv(chatEnvSchema, {})).toThrow(
      /GEMINI_API_KEY: is required \(LLM_PROVIDER=gemini\)/,
    );
    expect(() => parseEnv(chatEnvSchema, { ...keys, RETRIEVAL_TOP_K: 'abc' })).not.toThrow(
      /g-key|v-key/,
    );
  });

  it('models are configured independently of each other', () => {
    const env = parseEnv(chatEnvSchema, {
      ...keys,
      GEMINI_MODEL: 'gemini-custom',
      OPENAI_MODEL: 'gpt-custom',
      ANTHROPIC_MODEL: 'claude-custom',
    });
    expect(env).toMatchObject({
      GEMINI_MODEL: 'gemini-custom',
      OPENAI_MODEL: 'gpt-custom',
      ANTHROPIC_MODEL: 'claude-custom',
    });
  });

  it('defaults follow PLAN.md §12: 50 candidates, top 10, k = 60; Gemini primary models', () => {
    const env = parseEnv(chatEnvSchema, keys);
    expect(env).toMatchObject({
      EMBEDDING_MODEL: 'voyage-4',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      OPENAI_MODEL: 'gpt-4o-mini',
      LLM_TIMEOUT_SECONDS: 60,
      RETRIEVAL_CANDIDATES: 50,
      RETRIEVAL_TOP_K: 10,
      RETRIEVAL_RRF_K: 60,
    });
    expect(chatConfigFromEnv(env)).toEqual(DEFAULT_CHAT_CONFIG);
  });

  it('rejects out-of-range settings', () => {
    expect(() => parseEnv(chatEnvSchema, { ...keys, RETRIEVAL_TOP_K: '0' })).toThrow(
      /RETRIEVAL_TOP_K/,
    );
    expect(() => parseEnv(chatEnvSchema, { ...keys, LLM_TIMEOUT_SECONDS: '1' })).toThrow(
      /LLM_TIMEOUT_SECONDS/,
    );
    expect(() => parseEnv(chatEnvSchema, { ...keys, EMBEDDING_DIMENSIONS: '512' })).toThrow(
      /EMBEDDING_DIMENSIONS/,
    );
  });
});

describe('LLM provider selection (Gemini, OpenAI, Anthropic; Voyage for embeddings)', () => {
  const voyage = { VOYAGE_API_KEY: 'v-key' };

  it('defaults: Gemini, no fallback; Voyage stays the only embedding provider', () => {
    const env = parseEnv(chatEnvSchema, { ...voyage, GEMINI_API_KEY: 'g' });
    expect(env).toMatchObject({
      LLM_PROVIDER: 'gemini',
      EMBEDDING_PROVIDER: 'voyage',
      ANTHROPIC_MODEL: 'claude-opus-5-5',
    });
    expect(env.LLM_FALLBACK_PROVIDER).toBeUndefined();
    expect(() =>
      parseEnv(chatEnvSchema, { ...voyage, GEMINI_API_KEY: 'g', EMBEDDING_PROVIDER: 'gemini' }),
    ).toThrow(/EMBEDDING_PROVIDER/);
  });

  it.each([
    ['gemini', 'GEMINI_API_KEY'],
    ['openai', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
  ])('LLM_PROVIDER=%s needs only %s (and Voyage)', (provider, keyVar) => {
    const env = parseEnv(chatEnvSchema, { ...voyage, LLM_PROVIDER: provider, [keyVar]: 'k' });
    expect(env.LLM_PROVIDER).toBe(provider);
    expect(() => parseEnv(chatEnvSchema, { ...voyage, LLM_PROVIDER: provider })).toThrow(
      new RegExp(`${keyVar}: is required \\(LLM_PROVIDER=${provider}\\)`),
    );
    // No other provider's key is asked for.
    let message = '';
    try {
      parseEnv(chatEnvSchema, { ...voyage, LLM_PROVIDER: provider });
    } catch (err) {
      message = (err as Error).message;
    }
    const others = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].filter(
      (k) => k !== keyVar,
    );
    for (const other of others) expect(message).not.toContain(other);
  });

  it('an empty key counts as missing', () => {
    expect(() =>
      parseEnv(chatEnvSchema, { ...voyage, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: '' }),
    ).toThrow(/ANTHROPIC_API_KEY: is required/);
  });

  it('a key alone never enables a fallback', () => {
    const env = parseEnv(chatEnvSchema, {
      ...voyage,
      GEMINI_API_KEY: 'g',
      OPENAI_API_KEY: 'o',
      ANTHROPIC_API_KEY: 'a',
    });
    expect(env.LLM_FALLBACK_PROVIDER).toBeUndefined();
    expect(
      parseEnv(chatEnvSchema, { ...voyage, GEMINI_API_KEY: 'g', LLM_FALLBACK_PROVIDER: '' })
        .LLM_FALLBACK_PROVIDER,
    ).toBeUndefined();
  });

  it('an explicit fallback needs its own key and must differ from the primary', () => {
    expect(() =>
      parseEnv(chatEnvSchema, {
        ...voyage,
        GEMINI_API_KEY: 'g',
        LLM_FALLBACK_PROVIDER: 'anthropic',
      }),
    ).toThrow(/ANTHROPIC_API_KEY: is required \(LLM_FALLBACK_PROVIDER=anthropic\)/);
    expect(
      parseEnv(chatEnvSchema, {
        ...voyage,
        GEMINI_API_KEY: 'g',
        LLM_FALLBACK_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'a',
      }).LLM_FALLBACK_PROVIDER,
    ).toBe('anthropic');
    expect(() =>
      parseEnv(chatEnvSchema, {
        ...voyage,
        LLM_PROVIDER: 'openai',
        OPENAI_API_KEY: 'o',
        LLM_FALLBACK_PROVIDER: 'openai',
      }),
    ).toThrow(/LLM_FALLBACK_PROVIDER: must differ from LLM_PROVIDER/);
  });

  it('rejects unknown providers, naming the variable and never echoing values', () => {
    let message = '';
    try {
      parseEnv(chatEnvSchema, { ...voyage, LLM_PROVIDER: 'mistral', GEMINI_API_KEY: 'g-secret' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/LLM_PROVIDER/);
    expect(message).not.toContain('g-secret');
    expect(() =>
      parseEnv(chatEnvSchema, { ...voyage, GEMINI_API_KEY: 'g', LLM_FALLBACK_PROVIDER: 'x' }),
    ).toThrow(/LLM_FALLBACK_PROVIDER/);
  });

  it('every missing key is reported at once, with other invalid settings', () => {
    expect(() =>
      parseEnv(chatEnvSchema, {
        LLM_PROVIDER: 'anthropic',
        LLM_FALLBACK_PROVIDER: 'openai',
        RETRIEVAL_TOP_K: '0',
      }),
    ).toThrow(
      /VOYAGE_API_KEY: is required[\s\S]*RETRIEVAL_TOP_K[\s\S]*ANTHROPIC_API_KEY: is required[\s\S]*OPENAI_API_KEY: is required/,
    );
  });

  it('the shared provider names match the API configuration', () => {
    expect([...LLM_PROVIDERS]).toEqual([...LLM_PROVIDER_NAMES]);
  });
});
