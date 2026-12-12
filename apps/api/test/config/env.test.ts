import { describe, expect, it } from 'vitest';
import { EnvError, appEnvSchema, dbEnvSchema, parseEnv } from '../../src/config/env.js';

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
      ANTHROPIC_API_KEY: 'a',
      MAX_PAGES: '250',
    });
    expect(env).toMatchObject({
      NODE_ENV: 'development',
      EMBEDDING_MODEL: 'voyage-4',
      EMBEDDING_DIMENSIONS: 1024,
      LLM_MODEL: 'claude-opus-5-5',
      MAX_PAGES: 250,
      MAX_FILE_BYTES: 52_428_800,
      MAX_STORAGE_BYTES_PER_USER: 524_288_000,
    });
  });

  it('requires provider keys for the app configuration', () => {
    expect(() =>
      parseEnv(appEnvSchema, { DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag' }),
    ).toThrow(/VOYAGE_API_KEY: is required[\s\S]*ANTHROPIC_API_KEY: is required/);
  });

  it('rejects an embedding dimension the schema was not built for', () => {
    expect(() =>
      parseEnv(appEnvSchema, {
        DATABASE_URL_RUNTIME: 'postgres://r:p@localhost/rag',
        VOYAGE_API_KEY: 'v',
        ANTHROPIC_API_KEY: 'a',
        EMBEDDING_DIMENSIONS: '512',
      }),
    ).toThrow(/EMBEDDING_DIMENSIONS/);
  });
});
