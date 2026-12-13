// Provider endpoint overrides (*_BASE_URL) and the offline mock provider used by the Docker
// mock override: the real SDK clients must work against the mock, and nothing here reaches a
// real provider.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockProviderServer, type MockProviderStats } from '../../scripts/mock-providers.js';
import { chatEnvSchema, parseEnv, workerEnvSchema } from '../../src/config/env.js';
import { startHeartbeat } from '../../src/heartbeat.js';
import { createEmbeddingProvider } from '../../src/providers/embedding/index.js';
import { createLlmProvider, overriddenEndpoints } from '../../src/providers/llm/index.js';
import { LLM_PROVIDERS } from '../../src/config/env.js';

const silent = pino({ level: 'silent' });
let base = '';
let stats: MockProviderStats;
let close: () => Promise<void>;
/** Providers the mock answers with HTTP 503 (mutable per test). */
const failing = new Set<string>();

beforeAll(async () => {
  const mock = createMockProviderServer(failing);
  stats = mock.stats;
  await new Promise<void>((r) => mock.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`;
  close = () =>
    new Promise((r) => {
      mock.server.close(() => {
        r();
      });
    });
});
afterAll(() => close());

function chatEnv(provider: string, extra: Record<string, string> = {}) {
  return parseEnv(chatEnvSchema, {
    VOYAGE_API_KEY: 'mock-key',
    VOYAGE_BASE_URL: `${base}/voyage/v1`,
    LLM_PROVIDER: provider,
    GEMINI_API_KEY: 'mock-key',
    OPENAI_API_KEY: 'mock-key',
    ANTHROPIC_API_KEY: 'mock-key',
    GEMINI_BASE_URL: `${base}/gemini`,
    OPENAI_BASE_URL: `${base}/openai/v1`,
    ANTHROPIC_BASE_URL: `${base}/anthropic`,
    ...extra,
  });
}

const passages = [
  {
    source: 'chunk:1',
    title: 'Handbook · v1 · p.1',
    blocks: ['Employees accrue 25 days of annual leave.', 'Remote work requires approval.'],
  },
];

describe('provider base URL settings', () => {
  it('accept http(s) URLs only and are optional', () => {
    expect(() => chatEnv('gemini', { GEMINI_BASE_URL: 'file:///etc/passwd' })).toThrow(
      /GEMINI_BASE_URL/,
    );
    const env = parseEnv(chatEnvSchema, { VOYAGE_API_KEY: 'k', GEMINI_API_KEY: 'k' });
    expect(env.GEMINI_BASE_URL).toBeUndefined();
    expect(overriddenEndpoints(env)).toEqual([]);
    expect(overriddenEndpoints(chatEnv('gemini'))).toEqual([
      'VOYAGE_BASE_URL',
      'GEMINI_BASE_URL',
      'OPENAI_BASE_URL',
      'ANTHROPIC_BASE_URL',
    ]);
  });

  it('send embeddings to VOYAGE_BASE_URL', async () => {
    const before = stats.calls.voyage;
    const embedder = createEmbeddingProvider(chatEnv('gemini'), { rateLimiter: null });
    const v = await embedder.embedQuery('annual leave');
    expect(v).toHaveLength(1024);
    expect(stats.calls.voyage).toBe(before + 1);
  });

  it.each(LLM_PROVIDERS)(
    'send %s requests to its base URL (cited answer, support, rewrite)',
    async (provider) => {
      const before = stats.calls[provider];
      const llm = createLlmProvider(chatEnv(provider), silent);
      const answer = await llm.generateAnswer({
        passages,
        question: 'How many days of annual leave?',
        standaloneQuery: null,
      });
      expect(answer.segments.map((s) => s.text).join('')).toContain('25 days of annual leave');
      expect(answer.segments.flatMap((s) => s.citations)[0]).toMatchObject({ source: 'chunk:1' });

      const support = await llm.checkSupport({
        question: 'How many days?',
        claims: [
          {
            id: 0,
            text: 'Employees accrue 25 days of annual leave.',
            evidence: [{ title: 'Handbook', text: 'Employees accrue 25 days of annual leave.' }],
          },
        ],
      });
      expect(support.verdicts).toEqual([{ id: 0, label: 'supported' }]);

      const rewrite = await llm.rewriteQuery({
        history: [{ question: 'Leave?', answer: '25 days.' }],
        question: 'And remote work?',
      });
      expect(rewrite.text).toBe('And remote work?');
      expect(stats.calls[provider]).toBe(before + 3);
    },
  );
});

describe('LLM_FALLBACK_PROVIDER against the mock', () => {
  it('answers with the fallback only when the primary fails with a retryable error', async () => {
    const llm = createLlmProvider(chatEnv('gemini', { LLM_FALLBACK_PROVIDER: 'openai' }), silent);
    const input = { passages, question: 'How many days of annual leave?', standaloneQuery: null };
    const ok = await llm.generateAnswer(input);
    expect(ok.fallbackUsed).toBeFalsy();
    failing.add('gemini');
    try {
      const viaFallback = await llm.generateAnswer(input);
      expect(viaFallback.fallbackUsed).toBe(true);
      expect(viaFallback.provider).toBe('openai');
    } finally {
      failing.delete('gemini');
    }
  });
});

describe('worker heartbeat', () => {
  it('writes the file while running and removes it on stop', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'heartbeat-'));
    const file = join(dir, 'beat');
    try {
      const hb = startHeartbeat(file, silent, 20);
      await new Promise((r) => setTimeout(r, 60));
      expect((await stat(file)).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
      hb.stop();
      await new Promise((r) => setTimeout(r, 20));
      await expect(stat(file)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is configured by WORKER_HEARTBEAT_FILE only', () => {
    const env = parseEnv(workerEnvSchema, {
      DATABASE_URL_RUNTIME: 'postgres://r:p@127.0.0.1:5433/rag',
      VOYAGE_API_KEY: 'k',
    });
    expect(env.WORKER_HEARTBEAT_FILE).toBeUndefined();
  });
});
