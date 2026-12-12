// M4: question answering through the HTTP API against the real database, as app_runtime, with
// a deterministic fake embedder and a scripted fake LLM (no provider is called).
import { Writable } from 'node:stream';
import type { AskResponse, Conversation, ConversationListResponse } from '@app/shared';
import type { Express } from 'express';
import type pg from 'pg';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import {
  ERROR_MESSAGE,
  NO_DOCUMENTS_MESSAGE,
  NOT_FOUND_MESSAGE,
  REFUSAL_MESSAGE,
} from '../../src/modules/chat/answer.js';
import { redactMessagesCitingVersions } from '../../src/modules/documents/redaction.js';
import {
  FakeLlm,
  cite,
  makeChatApp,
  reply,
  seedDocument,
  switchVersionSql,
  transientLlmError,
  vectorAt,
} from '../helpers/chat.js';
import { runtimePool } from '../helpers/db.js';
import { APP_ORIGIN, signup, type TestUser } from '../helpers/http.js';
import { fakeVector } from '../helpers/ingestion.js';

let pool: pg.Pool;
beforeAll(() => {
  pool = runtimePool(8);
});
afterAll(async () => {
  await pool.end();
});

/** A vector with cosine similarity `cos` to the fake query vector of `question`. */
const near = (question: string, cos: number, seed = 'n'): number[] =>
  vectorAt(fakeVector(question), fakeVector(seed), cos);

const Q1 = 'How long does a refund take?';

function ask(app: Express, user: TestUser, question: string, conversationId?: string) {
  return request(app)
    .post(conversationId ? `/api/conversations/${conversationId}/messages` : '/api/conversations')
    .set('Origin', APP_ORIGIN)
    .set('Cookie', user.cookie)
    .send({ question });
}

async function getConversation(app: Express, user: TestUser, id: string) {
  return request(app).get(`/api/conversations/${id}`).set('Cookie', user.cookie);
}

async function counts(
  userId: string,
): Promise<{ conversations: number; messages: number; citations: number }> {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<{ c: number; m: number; ci: number }>(
      `SELECT (SELECT count(*) FROM conversations)::int AS c, (SELECT count(*) FROM messages)::int AS m,
              (SELECT count(*) FROM citations)::int AS ci`,
    );
    const r = rows[0] as { c: number; m: number; ci: number };
    return { conversations: r.c, messages: r.m, citations: r.ci };
  });
}

/** A user with one document whose chunks match Q1. */
async function userWithHandbook(app: Express) {
  const user = await signup(app);
  const doc = await seedDocument(pool, user.id, {
    title: 'Employee Handbook',
    chunks: [
      {
        blocks: ['Refunds are processed within 30 days.', 'Store credit is issued after 30 days.'],
        pages: [4, 5],
        vector: near(Q1, 0.8, 'r1'),
      },
      { blocks: ['Parking is free for staff.'], pageStart: 9, vector: near(Q1, 0.1, 'p1') },
    ],
  });
  return { user, doc };
}

describe('answering with citations', () => {
  it('retrieves, generates from passages, maps citations and persists the exchange', async () => {
    const { app, llm, embedder } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    llm.onGenerate = (call) =>
      Promise.resolve(
        reply(
          'STATUS: ANSWERED\n',
          [
            'Refunds are processed within 30 days',
            [cite(call.passages, doc.chunkIds[0] as string, 0, 1)],
          ],
          ', after which store credit is issued',
          ['.', [cite(call.passages, doc.chunkIds[0] as string, 1, 2)]],
          '\nMISSING:\n',
        ),
      );

    const res = await ask(app, user, Q1);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const body = res.body as AskResponse;
    expect(body.conversation.title).toBe(Q1);
    expect(body.question).toMatchObject({ role: 'user', content: Q1, outcome: null });
    expect(body.answer).toMatchObject({
      role: 'assistant',
      outcome: 'answered',
      content: 'Refunds are processed within 30 days [1], after which store credit is issued. [2]',
      missingInfo: [],
    });
    expect(body.answer.citations).toEqual([
      {
        ordinal: 1,
        documentId: doc.documentId,
        versionId: doc.versionId,
        chunkId: doc.chunkIds[0],
        documentTitle: 'Employee Handbook',
        versionNo: 1,
        pageStart: 4,
        pageEnd: 4,
        quotedText: 'Refunds are processed within 30 days.',
      },
      expect.objectContaining({
        ordinal: 2,
        pageStart: 5,
        pageEnd: 5,
        quotedText: 'Store credit is issued after 30 days.',
      }),
    ]);

    // What the providers saw.
    expect(embedder.queries).toEqual([Q1]);
    expect(llm.rewrites).toHaveLength(0); // first question: no rewrite
    const gen = llm.generations[0];
    expect(gen?.question).toBe(Q1);
    expect(gen?.standaloneQuery).toBeNull();
    expect(gen?.passages[0]).toEqual({
      source: `chunk:${doc.chunkIds[0]}`,
      title: 'Employee Handbook · v1 · pp.4–5',
      blocks: ['Refunds are processed within 30 days.', 'Store credit is issued after 30 days.'],
    });

    // Persisted exactly as returned.
    const conv = (await getConversation(app, user, body.conversation.id)).body as Conversation;
    expect(conv.messages).toEqual([body.question, body.answer]);

    // retrieval_meta holds ids and scores only: no document text, no question text.
    const meta = await withUser(pool, user.id, async ({ client }) => {
      const r = await client.query<{ retrieval_meta: Record<string, unknown> }>(
        'SELECT retrieval_meta FROM messages WHERE id = $1',
        [body.answer.id],
      );
      return r.rows[0]?.retrieval_meta;
    });
    const metaText = JSON.stringify(meta);
    expect(metaText).not.toMatch(/Refunds|Parking|refund take/i);
    expect(meta).toMatchObject({
      embeddingModel: 'fake-embed-1',
      llmModel: 'fake-llm',
      answeredBy: 'fake-llm',
      attempts: 1,
      invalidCitations: 0,
      candidates: { vector: 2 },
      context: [doc.chunkIds[0], doc.chunkIds[1]],
    });
  });

  it('sends at most topK passages, all from the caller and current versions', async () => {
    const { app, llm } = makeChatApp(pool);
    const user = await signup(app);
    const docs = [];
    for (let d = 0; d < 3; d++) {
      docs.push(
        await seedDocument(pool, user.id, {
          title: `Doc ${d}`,
          chunks: Array.from({ length: 6 }, (_, i) => ({
            blocks: [`Doc ${d} paragraph ${i} about refunds.`],
            vector: near(Q1, 0.5 + i * 0.05, `d${d}c${i}`),
          })),
        }),
      );
    }
    const res = await ask(app, user, Q1);
    expect(res.status).toBe(201);
    const sent = llm.generations[0]?.passages ?? [];
    expect(sent).toHaveLength(10);
    const allowed = new Set(docs.flatMap((d) => d.chunkIds.map((id) => `chunk:${id}`)));
    expect(sent.every((p) => allowed.has(p.source))).toBe(true);
  });
});

describe('outcomes without an answer', () => {
  it('no ready documents: fixed reply, no provider call, still saved; pending documents noted', async () => {
    const { app, llm, embedder } = makeChatApp(pool);
    const user = await signup(app);
    await seedDocument(pool, user.id, {
      current: false,
      chunks: [{ blocks: ['Not ready yet.'], vector: near(Q1, 0.9) }],
    });
    const res = await ask(app, user, Q1);
    expect(res.status).toBe(201);
    const body = res.body as AskResponse;
    expect(body.answer.outcome).toBe('not_found');
    expect(body.answer.content).toBe(
      `${NO_DOCUMENTS_MESSAGE}\n\n1 document is still being processed and was not searched.`,
    );
    expect(embedder.queries).toEqual([]);
    expect(llm.generations).toEqual([]);
  });

  it('early exit when nothing relevant was retrieved: not found, no generation call', async () => {
    const { app, llm } = makeChatApp(pool);
    const user = await signup(app);
    await seedDocument(pool, user.id, {
      chunks: [{ blocks: ['Quarterly parking allocation.'], vector: near(Q1, 0.05) }],
    });
    const res = await ask(app, user, Q1);
    expect((res.body as AskResponse).answer).toMatchObject({
      outcome: 'not_found',
      content: NOT_FOUND_MESSAGE,
      citations: [],
    });
    expect(llm.generations).toHaveLength(0);
  });

  it('the model says NOT_FOUND: fixed message, missing items kept, no citations', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    llm.onGenerate = (call) =>
      Promise.resolve(
        reply(
          'STATUS: NOT_FOUND\n',
          ['ignored', [cite(call.passages, doc.chunkIds[0] as string)]],
          '\nMISSING:\n- refund time for gift cards\n',
        ),
      );
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer).toMatchObject({
      outcome: 'not_found',
      content: NOT_FOUND_MESSAGE,
      missingInfo: ['refund time for gift cards'],
      citations: [],
    });
    expect((await counts(user.id)).citations).toBe(0);
  });

  it('PARTIAL and CONFLICT are kept with their citations and missing items', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    llm.onGenerate = (call) =>
      Promise.resolve(
        reply(
          'STATUS: PARTIAL\n',
          ['Refunds take 30 days.', [cite(call.passages, doc.chunkIds[0] as string)]],
          '\nMISSING:\n- gift cards\n',
        ),
      );
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer).toMatchObject({ outcome: 'partial', missingInfo: ['gift cards'] });
    expect(body.answer.citations).toHaveLength(1);

    llm.onGenerate = (call) =>
      Promise.resolve(
        reply(
          'STATUS: CONFLICT\n',
          ['One section says 30 days', [cite(call.passages, doc.chunkIds[0] as string, 0, 1)]],
          '; another implies more',
          ['.', [cite(call.passages, doc.chunkIds[0] as string, 1, 2)]],
        ),
      );
    const conflict = (await ask(app, user, Q1, body.conversation.id)).body as AskResponse;
    expect(conflict.answer.outcome).toBe('conflict');
    expect(conflict.answer.citations).toHaveLength(2);
  });
});

describe('citations are never invented', () => {
  it('drops citations to chunks that were not retrieved, or to another user, or with wrong text', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    const other = await signup(app);
    const foreign = await seedDocument(pool, other.id, {
      chunks: [{ blocks: ['Other user secret.'], vector: near(Q1, 0.99) }],
    });
    llm.onGenerate = (call) =>
      Promise.resolve(
        reply(
          'STATUS: ANSWERED\n',
          [
            'Refunds take 30 days.',
            [
              {
                source: `chunk:${foreign.chunkIds[0]}`,
                searchResultIndex: 0,
                startBlockIndex: 0,
                endBlockIndex: 1,
                citedText: 'Other user secret.',
              },
              {
                ...cite(call.passages, doc.chunkIds[0] as string),
                citedText: 'Refunds are processed within 3 days.',
              },
              { ...cite(call.passages, doc.chunkIds[0] as string), endBlockIndex: 5 },
            ],
          ],
          '\nMISSING:\n',
        ),
      );
    const body = (await ask(app, user, Q1)).body as AskResponse;
    // Nothing traceable: not shown as an answer.
    expect(body.answer).toMatchObject({
      outcome: 'not_found',
      content: NOT_FOUND_MESSAGE,
      citations: [],
    });
    // The other user's chunk was never sent to the model.
    expect(llm.generations[0]?.passages.map((p) => p.source)).not.toContain(
      `chunk:${foreign.chunkIds[0]}`,
    );
    const meta = await withUser(
      pool,
      user.id,
      async ({ client }) =>
        (
          await client.query<{ m: { invalidCitations: number; uncitedAnswerSuppressed: boolean } }>(
            'SELECT retrieval_meta AS m FROM messages WHERE id = $1',
            [body.answer.id],
          )
        ).rows[0]?.m,
    );
    expect(meta).toMatchObject({ invalidCitations: 3, uncitedAnswerSuppressed: true });
    expect((await counts(user.id)).citations).toBe(0);
  });
});

describe('malformed model output and refusals', () => {
  it('retries once on unparseable output, then succeeds', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    llm.onGenerate = (call, attempt) =>
      Promise.resolve(
        attempt === 1
          ? reply('Here is your answer: 30 days.')
          : reply('STATUS: ANSWERED\n', [
              '30 days.',
              [cite(call.passages, doc.chunkIds[0] as string)],
            ]),
      );
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer.outcome).toBe('answered');
    expect(llm.generations).toHaveLength(2);
  });

  it('unparseable twice (or truncated): outcome error with a fixed message, no citations', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user } = await userWithHandbook(app);
    llm.onGenerate = (_call, attempt) =>
      Promise.resolve(
        attempt === 1
          ? { ...reply('STATUS: ANSWERED\nhalf'), stopReason: 'max_tokens' as const }
          : reply('nonsense'),
      );
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer).toMatchObject({ outcome: 'error', content: ERROR_MESSAGE, citations: [] });
    expect(llm.generations).toHaveLength(2);
  });

  it('a refusal is not retried and is saved as an error', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user } = await userWithHandbook(app);
    llm.onGenerate = () => Promise.resolve({ ...reply(''), stopReason: 'refusal' as const });
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer).toMatchObject({ outcome: 'error', content: REFUSAL_MESSAGE });
    expect(llm.generations).toHaveLength(1);
  });
});

describe('provider failures leave the conversation unchanged', () => {
  it.each(['embedding', 'generation', 'rewrite'] as const)(
    '%s failure: 503, nothing saved',
    async (stage) => {
      const { app, llm, embedder } = makeChatApp(pool);
      const { user, doc } = await userWithHandbook(app);
      llm.onGenerate = (call) =>
        Promise.resolve(
          reply('STATUS: ANSWERED\n', [
            '30 days.',
            [cite(call.passages, doc.chunkIds[0] as string)],
          ]),
        );
      // An existing conversation with one exchange.
      const first = (await ask(app, user, Q1)).body as AskResponse;
      const before = await counts(user.id);
      expect(before).toEqual({ conversations: 1, messages: 2, citations: 1 });

      if (stage === 'embedding') embedder.queryFailures = 10;
      if (stage === 'generation') llm.onGenerate = () => Promise.reject(transientLlmError());
      if (stage === 'rewrite') llm.onRewrite = () => Promise.reject(transientLlmError());

      const followUp = await ask(app, user, 'And store credit?', first.conversation.id);
      expect(followUp.status).toBe(503);
      expect(followUp.body).toEqual({
        error: {
          code: 'provider_unavailable',
          message:
            'The answering service is temporarily unavailable. Your question was not saved; please try again.',
        },
      });
      expect(followUp.headers['retry-after']).toBe('30');
      const fresh = await ask(app, user, Q1);
      // A new conversation is created only with its answer: rewrite is not used without history.
      if (stage === 'rewrite') expect(fresh.status).toBe(201);
      else expect(fresh.status).toBe(503);
      const after = await counts(user.id);
      expect(after.messages - before.messages).toBe(stage === 'rewrite' ? 2 : 0);
      const conv = (await getConversation(app, user, first.conversation.id)).body as Conversation;
      expect(conv.messages.map((m) => m.id)).toEqual([first.question.id, first.answer.id]);
    },
  );

  it('unexpected errors are 500 and also save nothing', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user } = await userWithHandbook(app);
    llm.onGenerate = () => Promise.reject(new Error('bug'));
    const res = await ask(app, user, Q1);
    expect(res.status).toBe(500);
    expect(await counts(user.id)).toEqual({ conversations: 0, messages: 0, citations: 0 });
  });
});

describe('follow-up questions', () => {
  it('rewrites from the last 3 shown turns; redacted and failed answers are not sent', async () => {
    const { app, llm, embedder } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    embedder.defaultQueryVector = fakeVector(Q1);
    llm.onGenerate = (call) =>
      Promise.resolve(
        reply(
          'STATUS: ANSWERED\n',
          ['Refunds take 30 days.', [cite(call.passages, doc.chunkIds[0] as string)]],
          '\nMISSING:\n',
        ),
      );
    const first = (await ask(app, user, Q1)).body as AskResponse;
    const convId = first.conversation.id;

    llm.onRewrite = (input) =>
      Promise.resolve({ text: `standalone: ${input.question}`, stopReason: 'end_turn' });
    for (const q of ['Q2?', 'Q3?', 'Q4?'])
      expect((await ask(app, user, q, convId)).status).toBe(201);

    // The 4th question saw the previous 3 turns (not the first), oldest first, markers stripped.
    const last = llm.rewrites.at(-1);
    expect(last?.question).toBe('Q4?');
    expect(last?.history.map((t) => t.question)).toEqual([Q1, 'Q2?', 'Q3?']);
    expect(last?.history[0]?.answer).toBe('Refunds take 30 days.');
    // The rewritten query is what gets embedded and searched; generation sees both forms.
    expect(embedder.queries.at(-1)).toBe('standalone: Q4?');
    expect(llm.generations.at(-1)).toMatchObject({
      question: 'Q4?',
      standaloneQuery: 'standalone: Q4?',
    });

    // Redact the turns that cited the document (as replacement does), then fail one answer.
    await withUser(pool, user.id, (tx) =>
      redactMessagesCitingVersions(tx, [doc.versionId], 'source_replaced', 'Employee Handbook'),
    );
    llm.onGenerate = () => Promise.resolve(reply('garbage'));
    expect(((await ask(app, user, 'Q5?', convId)).body as AskResponse).answer.outcome).toBe(
      'error',
    );
    llm.rewrites = [];
    await ask(app, user, 'Q6?', convId);
    const hist = llm.rewrites[0]?.history ?? [];
    // Redacted exchanges are left out entirely; the failed answer's question stays, its text does not.
    expect(hist).toEqual([{ question: 'Q5?', answer: null }]);
    expect(JSON.stringify(llm.rewrites)).not.toContain('Refunds take 30 days');
  });

  it('an unusable rewrite falls back to the original question', async () => {
    const { app, llm, embedder } = makeChatApp(pool);
    const { user } = await userWithHandbook(app);
    const first = (await ask(app, user, Q1)).body as AskResponse;
    llm.onRewrite = () => Promise.resolve({ text: null, stopReason: 'max_tokens' });
    await ask(app, user, 'What about store credit?', first.conversation.id);
    expect(embedder.queries.at(-1)).toBe('What about store credit?');
    expect(llm.generations.at(-1)?.standaloneQuery ?? null).toBeNull();
  });
});

describe('current versions only', () => {
  it('a replacement still processing is invisible; after switch-over only the new version is used', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    const v2 = await seedDocument(pool, user.id, {
      documentId: doc.documentId,
      versionNo: 2,
      current: false,
      chunks: [
        { blocks: ['Refunds are now processed within 14 days.'], vector: near(Q1, 0.99, 'v2') },
      ],
    });
    await ask(app, user, Q1);
    const sources = llm.generations[0]?.passages.map((p) => p.source) ?? [];
    expect(sources).not.toContain(`chunk:${v2.chunkIds[0]}`);
    expect(sources).toContain(`chunk:${doc.chunkIds[0]}`);

    await withUser(pool, user.id, ({ client }) =>
      switchVersionSql(client, doc.documentId, v2.versionId),
    );
    await ask(app, user, Q1);
    const after = llm.generations[1]?.passages ?? [];
    expect(after.map((p) => p.source)).toEqual([`chunk:${v2.chunkIds[0]}`]);
    expect(after[0]?.title).toBe('Employee Handbook · v2 · p.1');
  });

  it('an answer whose source was replaced while it was generated is saved redacted', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    const v2 = await seedDocument(pool, user.id, {
      documentId: doc.documentId,
      versionNo: 2,
      current: false,
      chunks: [{ blocks: ['New text.'], vector: near(Q1, 0.2, 'v2b') }],
    });
    llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        '30 days.',
        [cite(call.passages, doc.chunkIds[0] as string)],
      ]);
      await withUser(pool, user.id, ({ client }) =>
        switchVersionSql(client, doc.documentId, v2.versionId),
      );
      return answer;
    };
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_replaced',
      citations: [],
      content:
        "This answer cited an earlier version of 'Employee Handbook' that has since been replaced. Ask again to get an answer from the current version.",
    });
    expect(body.question.content).toBe(Q1);
    expect((await counts(user.id)).citations).toBe(0);
  });

  it('an answer whose source was deleted while it was generated is saved redacted', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        '30 days.',
        [cite(call.passages, doc.chunkIds[0] as string)],
      ]);
      await withUser(pool, user.id, ({ client }) =>
        client.query('DELETE FROM documents WHERE id = $1', [doc.documentId]),
      );
      return answer;
    };
    const body = (await ask(app, user, Q1)).body as AskResponse;
    expect(body.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_deleted',
      citations: [],
    });
  });
});

describe('concurrency', () => {
  it('an activation in progress at save time is waited for, and its result is respected', async () => {
    const { app, llm } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    const v2 = await seedDocument(pool, user.id, {
      documentId: doc.documentId,
      versionNo: 2,
      current: false,
      chunks: [{ blocks: ['New text.'], vector: near(Q1, 0.2, 'v2c') }],
    });
    // "Activation": locks the document FOR UPDATE before the answer is saved and commits the
    // switch only after the save has started (and must therefore wait for it).
    let activation: Promise<void> = Promise.resolve();
    llm.onGenerate = async (call) => {
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      activation = withUser(pool, user.id, async ({ client }) => {
        await client.query('SELECT 1 FROM documents WHERE id = $1 FOR UPDATE', [doc.documentId]);
        locked();
        await new Promise((r) => setTimeout(r, 300));
        await switchVersionSql(client, doc.documentId, v2.versionId);
      });
      await isLocked;
      return reply('STATUS: ANSWERED\n', [
        '30 days.',
        [cite(call.passages, doc.chunkIds[0] as string)],
      ]);
    };
    const res = await ask(app, user, Q1);
    await activation; // committed without error (no FK violation from a racing citation)
    expect((res.body as AskResponse).answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_replaced',
    });
    const current = await withUser(
      pool,
      user.id,
      async ({ client }) =>
        (
          await client.query<{ v: string }>(
            'SELECT current_version_id AS v FROM documents WHERE id = $1',
            [doc.documentId],
          )
        ).rows[0]?.v,
    );
    expect(current).toBe(v2.versionId);
  });

  it('concurrent questions in one conversation are saved as contiguous exchanges', async () => {
    const { app, llm, embedder } = makeChatApp(pool);
    const { user, doc } = await userWithHandbook(app);
    embedder.defaultQueryVector = fakeVector(Q1);
    const first = (await ask(app, user, Q1)).body as AskResponse;
    const convId = first.conversation.id;
    // Hold every generation until all three are in flight.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inFlight = 0;
    llm.onGenerate = async (call) => {
      if (++inFlight === 3) release();
      await gate;
      return reply('STATUS: ANSWERED\n', [
        `About ${call.question}`,
        [cite(call.passages, doc.chunkIds[0] as string)],
      ]);
    };
    const results = await Promise.all(['A?', 'B?', 'C?'].map((q) => ask(app, user, q, convId)));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const conv = (await getConversation(app, user, convId)).body as Conversation;
    expect(conv.messages).toHaveLength(8);
    for (let i = 0; i < 8; i += 2) {
      const q = conv.messages[i];
      const a = conv.messages[i + 1];
      expect(q?.role).toBe('user');
      expect(a?.role).toBe('assistant');
      if (i > 0) expect(a?.content).toBe(`About ${q?.content} [1]`);
    }
  });
});

describe('isolation and access', () => {
  it("another user's conversation is 404 to read or to ask in, and is not listed", async () => {
    const { app } = makeChatApp(pool);
    const { user: a } = await userWithHandbook(app);
    const b = await signup(app);
    const conv = ((await ask(app, a, Q1)).body as AskResponse).conversation;
    expect((await getConversation(app, b, conv.id)).status).toBe(404);
    expect((await ask(app, b, 'hello?', conv.id)).status).toBe(404);
    expect((await request(app).get('/api/conversations').set('Cookie', b.cookie)).body).toEqual({
      conversations: [],
    });
    const listA = (await request(app).get('/api/conversations').set('Cookie', a.cookie))
      .body as ConversationListResponse;
    expect(listA.conversations.map((c) => c.id)).toEqual([conv.id]);
    expect(await counts(b.id)).toEqual({ conversations: 0, messages: 0, citations: 0 });
    expect((await getConversation(app, a, 'not-a-uuid')).status).toBe(404);
  });

  it("a user's question never retrieves another user's content", async () => {
    const { app, llm } = makeChatApp(pool);
    await userWithHandbook(app);
    const b = await signup(app);
    const docB = await seedDocument(pool, b.id, {
      chunks: [{ blocks: ['B only: unrelated canteen menu.'], vector: near(Q1, 0.5, 'b') }],
    });
    await ask(app, b, Q1);
    const sent = llm.generations[0]?.passages ?? [];
    expect(sent.map((p) => p.source)).toEqual([`chunk:${docB.chunkIds[0]}`]);
    expect(JSON.stringify(sent)).not.toContain('Refunds');
  });

  it('requires authentication and a valid question', async () => {
    const { app } = makeChatApp(pool);
    const user = await signup(app);
    expect(
      (
        await request(app)
          .post('/api/conversations')
          .set('Origin', APP_ORIGIN)
          .send({ question: 'x' })
      ).status,
    ).toBe(401);
    expect((await request(app).get('/api/conversations')).status).toBe(401);
    for (const body of [
      {},
      { question: '   ' },
      { question: 'x'.repeat(2001) },
      { question: 'x', extra: 1 },
    ]) {
      const res = await request(app)
        .post('/api/conversations')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', user.cookie)
        .send(body);
      expect(res.status).toBe(400);
    }
    // State-changing requests from another origin are refused.
    expect(
      (
        await request(app)
          .post('/api/conversations')
          .set('Origin', 'https://evil.example')
          .set('Cookie', user.cookie)
          .send({ question: 'x' })
      ).status,
    ).toBe(403);
    expect(await counts(user.id)).toEqual({ conversations: 0, messages: 0, citations: 0 });
  });

  it('questions are rate limited per user', async () => {
    const { app } = makeChatApp(pool, {
      config: {
        chat: {
          ...(await import('../../src/config/appConfig.js')).DEFAULT_CHAT_CONFIG,
          rateLimitPerHour: 2,
        },
      },
    });
    const a = await signup(app);
    const b = await signup(app);
    expect((await ask(app, a, 'one?')).status).toBe(201);
    expect((await ask(app, a, 'two?')).status).toBe(201);
    expect((await ask(app, a, 'three?')).status).toBe(429);
    expect((await ask(app, b, 'one?')).status).toBe(201);
  });
});

describe('logging', () => {
  it('logs no question, answer or document text on success or provider failure', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ level: 'trace' }, stream);
    const llm = new FakeLlm();
    const { app } = makeChatApp(pool, { llm, logger });
    const user = await signup(app);
    const doc = await seedDocument(pool, user.id, {
      chunks: [
        { blocks: ['SECRET-DOC-TEXT-7781 refunds.'], vector: near('SECRET-QUESTION-4412?', 0.9) },
      ],
    });
    llm.onGenerate = (call) =>
      Promise.resolve(
        reply('STATUS: ANSWERED\n', [
          'SECRET-ANSWER-9930',
          [cite(call.passages, doc.chunkIds[0] as string)],
        ]),
      );
    expect((await ask(app, user, 'SECRET-QUESTION-4412?')).status).toBe(201);
    llm.onGenerate = () => Promise.reject(transientLlmError());
    expect((await ask(app, user, 'SECRET-QUESTION-4412?')).status).toBe(503);

    const log = lines.join('');
    expect(log).toContain('question answered');
    expect(log).toContain('provider unavailable; nothing saved');
    for (const secret of ['SECRET-DOC-TEXT', 'SECRET-QUESTION', 'SECRET-ANSWER']) {
      expect(log).not.toContain(secret);
    }
  });
});
