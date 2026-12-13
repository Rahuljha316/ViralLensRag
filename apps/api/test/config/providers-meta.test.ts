// Provider selection: GET /api/meta/providers tells the web app which third parties receive
// document text (for the data-use notice). Public, names only, no keys or models.
import { providersResponseSchema } from '@app/shared';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { chatEnvSchema, parseEnv } from '../../src/config/env.js';
import { llmSelection } from '../../src/providers/llm/index.js';
import { runtimePool } from '../helpers/db.js';
import { testConfig } from '../helpers/http.js';

// The route never queries the database; the app still needs a pool.
const pool = runtimePool(1);
afterAll(() => pool.end());

function appFor(env: Record<string, string>) {
  const selection = llmSelection(parseEnv(chatEnvSchema, { VOYAGE_API_KEY: 'v-secret', ...env }));
  return createApp({
    pool,
    config: testConfig(),
    providers: {
      embeddings: 'voyage',
      llm: selection.provider,
      llmFallback: selection.fallback?.provider ?? null,
    },
  }).app;
}

describe('GET /api/meta/providers', () => {
  it('default: Voyage and Gemini, no fallback; no session needed', async () => {
    const res = await request(appFor({ GEMINI_API_KEY: 'g-secret' })).get('/api/meta/providers');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ embeddings: 'voyage', llm: 'gemini', llmFallback: null });
    expect(providersResponseSchema.parse(res.body)).toEqual(res.body);
  });

  it('names the configured provider and an explicitly configured fallback', async () => {
    const res = await request(
      appFor({
        LLM_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'a-secret',
        LLM_FALLBACK_PROVIDER: 'openai',
        OPENAI_API_KEY: 'o-secret',
      }),
    ).get('/api/meta/providers');
    expect(res.body).toEqual({ embeddings: 'voyage', llm: 'anthropic', llmFallback: 'openai' });
  });

  it('never reveals keys or models', async () => {
    const res = await request(
      appFor({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'o-secret', GEMINI_API_KEY: 'g-secret' }),
    ).get('/api/meta/providers');
    expect(res.text).not.toMatch(/secret|gpt|gemini-|claude-/);
    expect(res.body).toEqual({ embeddings: 'voyage', llm: 'openai', llmFallback: null });
  });

  it('is absent when the app is built without provider information', async () => {
    const app = createApp({ pool, config: testConfig() }).app;
    expect((await request(app).get('/api/meta/providers')).status).toBe(404);
  });
});
