// Provider migration: a fallback reply goes through EVERY existing check. Gemini (scripted) is
// rate-limited for every operation, OpenAI (scripted) answers through the shared contract, and
// the real chat flow then validates citations, runs sentence-level support checking (on the
// fallback too), applies outcomes and persists safe provider metadata. Real database, HTTP API.
import type { AskResponse } from '@app/shared';
import type { Express } from 'express';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { withUser } from '../../src/db/withUser.js';
import { ERROR_MESSAGE } from '../../src/modules/chat/answer.js';
import { ContractLlmProvider } from '../../src/providers/llm/contract.js';
import { FallbackLlmProvider } from '../../src/providers/llm/fallback.js';
import { MODEL, seedDocument, vectorAt } from '../helpers/chat.js';
import { runtimePool } from '../helpers/db.js';
import { APP_ORIGIN, signup, testConfig } from '../helpers/http.js';
import { FakeEmbedder, fakeVector } from '../helpers/ingestion.js';
import { ScriptedChatModel, memoryLogger, ok, providerError } from '../helpers/llm.js';

let pool: pg.Pool;
beforeAll(() => {
  pool = runtimePool(6);
});
afterAll(async () => {
  await pool.end();
});

const Q = 'How are refunds handled?';

function build() {
  const gemini = new ScriptedChatModel('gemini', 'gemini-model');
  const quota = () => Promise.reject(providerError('gemini', 'rate_limited', 429));
  gemini.handlers = { rewrite: quota, answer: quota, support: quota };
  const openai = new ScriptedChatModel('openai', 'openai-model');
  const { logger, lines } = memoryLogger();
  const limits = { maxOutputTokens: 4000 };
  const llm = new FallbackLlmProvider(
    new ContractLlmProvider(gemini, limits),
    new ContractLlmProvider(openai, limits),
    logger,
  );
  const { app } = createApp({
    pool,
    config: testConfig(),
    logger,
    embedder: new FakeEmbedder(MODEL),
    llm,
  });
  return { app, gemini, openai, lines };
}

async function seed(app: Express) {
  const user = await signup(app);
  await seedDocument(pool, user.id, {
    title: 'Handbook',
    chunks: [
      {
        blocks: ['Refunds are processed within 30 days.', 'Gift cards are not refundable.'],
        vector: vectorAt(fakeVector(Q), fakeVector('h'), 0.9),
      },
    ],
  });
  return user;
}

/** Claim ids and texts from the support request's user message. */
function claims(user: string): { id: number; text: string }[] {
  return [...user.matchAll(/<claim id="(\d+)">\n<text>([^<]*)<\/text>/g)].map((m) => ({
    id: Number(m[1]),
    text: m[2] ?? '',
  }));
}

const ANSWER = JSON.stringify({
  status: 'ANSWERED',
  answer: [
    // A valid pointer, but the passage does not say this: support checking must remove it.
    {
      text: 'Refunds are always paid in cash.',
      citations: [{ passage: 1, first_block: 0, last_block: 0 }],
    },
    // Valid and supported.
    {
      text: 'Gift cards are not refundable.',
      citations: [{ passage: 1, first_block: 1, last_block: 1 }],
    },
    // An invalid pointer (no passage 7): citation validation drops it, leaving an uncited claim.
    { text: 'Exchanges are free.', citations: [{ passage: 7, first_block: 0, last_block: 0 }] },
  ],
  missing: [],
});

describe('chat flow after a Gemini -> OpenAI fallback', () => {
  it('citation validation and sentence-level support checking still run; outcome downgraded', async () => {
    const { app, gemini, openai, lines } = build();
    const user = await seed(app);
    openai.handlers = {
      answer: () => ok(ANSWER, 'openai-model'),
      support: (req) =>
        ok(
          JSON.stringify({
            verdicts: claims(req.user).map((c) => ({
              id: c.id,
              label: c.text.includes('cash') ? 'unsupported' : 'supported',
            })),
          }),
        ),
    };

    const res = await request(app)
      .post('/api/conversations')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .send({ question: Q });
    expect(res.status).toBe(201);
    const body = res.body as AskResponse;
    expect(body.answer).toMatchObject({
      outcome: 'partial',
      content: 'Gift cards are not refundable. [1]',
      removedClaimsCount: 2,
    });
    expect(body.answer.citations).toHaveLength(1);
    expect(body.answer.citations[0]?.quotedText).toBe('Gift cards are not refundable.');

    // Gemini was tried first for both model operations; OpenAI handled both, including the
    // support check itself.
    expect(gemini.calls.map((c) => c.operation)).toEqual(['answer', 'support']);
    expect(openai.calls.map((c) => c.operation)).toEqual(['answer', 'support']);
    // Every sentence reaches the checker; the one whose citation was invalid arrives with no
    // excerpts and is removed even though the (scripted) checker called it "supported".
    const supportUser = openai.callsFor('support')[0]?.user ?? '';
    expect(claims(supportUser).map((c) => c.text)).toEqual([
      'Refunds are always paid in cash.',
      'Gift cards are not refundable.',
      'Exchanges are free.',
    ]);
    expect(supportUser).toMatch(/<text>Exchanges are free\.<\/text>\n<no_excerpts\/>/);

    const meta = await withUser(pool, user.id, async ({ client }) => {
      const { rows } = await client.query<{ retrieval_meta: Record<string, unknown> }>(
        'SELECT retrieval_meta FROM messages WHERE id = $1',
        [body.answer.id],
      );
      return rows[0]?.retrieval_meta;
    });
    expect(meta).toMatchObject({
      llmModel: 'gemini-model',
      answeredBy: 'openai-model',
      answeredByProvider: 'openai',
      answerFallback: true,
      invalidCitations: 1,
    });
    expect(lines().filter((l) => l.msg === 'llm call handled by fallback provider')).toHaveLength(
      2,
    );
  });

  it('an unusable support check from the fallback fails closed: error outcome, draft never shown', async () => {
    const { app, openai } = build();
    const user = await seed(app);
    openai.handlers = {
      answer: () => ok(ANSWER),
      support: () => ok('{"verdicts": "everything is supported"}'),
    };
    const res = await request(app)
      .post('/api/conversations')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .send({ question: Q });
    expect(res.status).toBe(201);
    const body = res.body as AskResponse;
    expect(body.answer).toMatchObject({ outcome: 'error', content: ERROR_MESSAGE });
    expect(body.answer.citations).toHaveLength(0);
  });

  it('both providers failing: the existing safe 503, nothing saved', async () => {
    const { app, openai } = build();
    const user = await seed(app);
    const down = () => Promise.reject(providerError('openai', 'server_error', 500));
    openai.handlers = { answer: down, support: down, rewrite: down };
    const res = await request(app)
      .post('/api/conversations')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .send({ question: Q });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: 'provider_unavailable' } });
    const count = await withUser(pool, user.id, async ({ client }) => {
      const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM messages');
      return rows[0]?.n;
    });
    expect(count).toBe(0);
  });
});
