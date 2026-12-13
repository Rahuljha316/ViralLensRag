// M6: document deletion through the HTTP API (PLAN.md §11), on the real pipeline: real upload,
// real PDF extraction and ingestion (fake embedder), chat with a scripted LLM. No provider is
// called. Covers complete removal, redaction, rollback, isolation and concurrency.
import type { Conversation, DocumentListResponse } from '@app/shared';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { saveExchange } from '../../src/modules/chat/repository.js';
import { REDACTED_CONVERSATION_TITLE } from '../../src/modules/documents/redaction.js';
import { hybridSearch } from '../../src/modules/retrieval/search.js';
import { reply } from '../helpers/chat.js';
import { memoryLogger } from '../helpers/llm.js';
import { runtimePool } from '../helpers/db.js';
import { listObjectKeys } from '../helpers/documents.js';
import { APP_ORIGIN, type TestUser } from '../helpers/http.js';
import { fakeVector, readFixture } from '../helpers/ingestion.js';
import {
  HANDBOOK_SENTENCE,
  Lifecycle,
  citeText,
  findText,
  queuedDeleteKeys,
  rowCounts,
} from '../helpers/lifecycle.js';

const DELETED_NOTICE = 'This answer cited a document that has since been deleted.';
const QUESTION_NOTICE =
  'This question quoted text from a document that has since been deleted, so it was removed.';
const Q_HOLD = 'Which deliveries are placed on hold?';
/** Pastes a whole sentence of the handbook (every term occurs in it, so full-text search finds it). */
const Q_QUOTE = `${HANDBOOK_SENTENCE.slice(0, -1)}?`;
const Q_PRICE = 'What is the unit price of the freshwater pressure pump?';
/** Names a price-list identifier, and shares no run of eight words with it. */
const Q_PRICE_ID = 'What is the unit price of PMP-3300, the freshwater pressure pump?';

let pool: pg.Pool;
let lc: Lifecycle;
let handbook: Buffer;
let priceList: Buffer;

beforeAll(async () => {
  pool = runtimePool(10);
  lc = await Lifecycle.start(pool);
  handbook = await readFixture('text-heavy.pdf');
  priceList = await readFixture('table-heavy.pdf');
});
afterAll(async () => {
  await lc.stop();
  await pool.end();
});

async function conversation(user: TestUser, id: string): Promise<Conversation> {
  const res = await request(lc.app).get(`/api/conversations/${id}`).set('Cookie', user.cookie);
  expect(res.status).toBe(200);
  return res.body as Conversation;
}

/** A user with the handbook (answered twice, once by a quoting question) and a price list. */
async function seededUser() {
  const user = await lc.signup();
  const hb = await lc.ready(user, handbook, undefined, 'operations-handbook.pdf');
  const pl = await lc.ready(user, priceList, undefined, 'price-list.pdf');
  lc.answerCiting('damaged pallets');
  const a1 = await lc.askOk(user, Q_HOLD);
  const a2 = await lc.askOk(user, Q_QUOTE, a1.conversation.id);
  lc.answerCiting('Freshwater pressure pump', 'It costs 276.00 euros.');
  const a3 = await lc.askOk(user, Q_PRICE);
  expect([a1, a2, a3].map((a) => a.answer.outcome)).toEqual(['answered', 'answered', 'answered']);
  expect(a1.answer.citations[0]?.documentId).toBe(hb.document.id);
  expect(a3.answer.citations[0]?.documentId).toBe(pl.document.id);
  return { user, hb, pl, conv1: a1.conversation.id, conv2: a3.conversation.id };
}

describe('deletion removes the document and everything derived from it', () => {
  it('versions, chunks, embeddings, blocks, files and citing answers; unrelated content is kept', async () => {
    const { user, hb, pl, conv1, conv2 } = await seededUser();
    // A replacement still waiting to be processed: its file must go too.
    const pending = await lc.upload(user, handbook, hb.document.id);
    const keysBefore = await lc.storageKeys(user.id);
    expect(keysBefore).toHaveLength(3);
    const before = await rowCounts(pool, user.id);

    const res = await lc.del(user, hb.document.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ redactedAnswers: 2, redactedQuestions: 1 });

    // Database: only the price list remains.
    const after = await rowCounts(pool, user.id);
    const priceChunks = await withUser(pool, user.id, async ({ client }) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM chunks WHERE document_id = $1',
        [pl.document.id],
      );
      return rows[0]?.n ?? 0;
    });
    expect(after).toMatchObject({ documents: 1, versions: 1, chunks: priceChunks });
    expect(after.messages).toBe(before.messages);
    expect(after.citations).toBe(1); // the price-list answer's

    // No trace of the handbook's text or title anywhere the user's data lives.
    expect(await findText(pool, user.id, 'damaged pallets')).toEqual([]);
    expect(await findText(pool, user.id, 'operations-handbook')).toEqual([]);
    expect(await findText(pool, user.id, 'Halvorsen Marine Supply Operations')).toEqual([]);

    // Conversation 1: the plain question is kept; the quoting question and both answers redacted.
    const c1 = await conversation(user, conv1);
    expect(c1.title).toBe(Q_HOLD);
    expect(c1.messages.map((m) => [m.role, m.content, m.outcome, m.redactionReason])).toEqual([
      ['user', Q_HOLD, null, null],
      ['assistant', DELETED_NOTICE, 'redacted', 'source_deleted'],
      ['user', QUESTION_NOTICE, null, 'source_deleted'],
      ['assistant', DELETED_NOTICE, 'redacted', 'source_deleted'],
    ]);
    expect(c1.messages.every((m) => m.citations.length === 0)).toBe(true);
    // Conversation 2 (the price list) is untouched.
    const c2 = await conversation(user, conv2);
    expect(c2.messages[1]).toMatchObject({
      outcome: 'answered',
      content: 'It costs 276.00 euros. [1]',
    });
    expect(c2.messages[1]?.citations).toHaveLength(1);

    // Files: the handbook's two keys are queued for deletion, the price list's is not.
    const plKey = (await lc.storageKeys(user.id))[0] as string;
    const hbKeys = keysBefore.filter((k) => k !== plKey).sort();
    expect(await queuedDeleteKeys(pool, keysBefore)).toEqual(hbKeys);
    await lc.runDeleteFiles(hbKeys);
    const onDisk = await listObjectKeys(lc.storage);
    expect(onDisk).toContain(plKey);
    for (const k of hbKeys) expect(onDisk).not.toContain(k);

    // The pending replacement's ingest job finds nothing to do.
    expect(await lc.ingest(user.id, pending.version.id)).toBe('skipped');

    // Listing and quota no longer count it.
    const list = (await request(lc.app).get('/api/documents').set('Cookie', user.cookie))
      .body as DocumentListResponse;
    expect(list.documents.map((d) => d.id)).toEqual([pl.document.id]);
    expect(list.usage).toMatchObject({ documentCount: 1, storageBytes: priceList.length });

    // Not searchable: neither retriever returns anything from it.
    const search = await withUser(pool, user.id, (tx) =>
      hybridSearch(tx, {
        queryVector: fakeVector('pallets'),
        queryText: 'damaged pallets hold purchasing',
        embeddingModel: lc.embedder.model,
        candidates: 50,
        topK: 10,
        rrfK: 60,
      }),
    );
    expect(search.chunks.some((c) => c.documentId === hb.document.id)).toBe(false);
    expect(search.ftsCandidates).toBe(0);
  });

  it('redacted exchanges never reach the model again', async () => {
    const { user, hb, conv1 } = await seededUser();
    expect((await lc.del(user, hb.document.id)).status).toBe(200);
    const rewrites = lc.llm.rewrites.length;
    lc.llm.onGenerate = () => Promise.resolve(reply('STATUS: NOT_FOUND\nMISSING:\n'));
    await lc.askOk(user, 'And who gets notified?', conv1);
    // Every earlier exchange in the conversation is redacted, so there is no history to rewrite.
    expect(lc.llm.rewrites.length).toBe(rewrites);
  });

  it('a conversation titled by a quoting first question gets a neutral title; missing items quoting it are cleared', async () => {
    const user = await lc.signup();
    const hb = await lc.ready(user, handbook);
    lc.answerCiting('damaged pallets');
    const quoting = await lc.askOk(user, Q_QUOTE);
    expect(quoting.conversation.title).toContain('damaged pallets');
    // A not-found answer whose missing item restates the document's text.
    lc.llm.onGenerate = () =>
      Promise.resolve(reply(`STATUS: NOT_FOUND\nMISSING:\n- whether ${HANDBOOK_SENTENCE}\n`));
    const nf = await lc.askOk(user, 'Are pallets inspected?');
    expect(nf.answer.outcome).toBe('not_found');
    expect(nf.answer.missingInfo.join(' ')).toContain('damaged pallets');

    const res = await lc.del(user, hb.document.id);
    expect(res.body).toEqual({ redactedAnswers: 1, redactedQuestions: 1 });
    expect((await conversation(user, quoting.conversation.id)).title).toBe(
      REDACTED_CONVERSATION_TITLE,
    );
    const nfConv = await conversation(user, nf.conversation.id);
    expect(nfConv.messages[0]?.content).toBe('Are pallets inspected?');
    expect(nfConv.messages[1]).toMatchObject({ outcome: 'not_found', missingInfo: [] });
    expect(await findText(pool, user.id, 'damaged pallets')).toEqual([]);
  });
});

describe('failure and rollback', () => {
  it('a failure inside the deletion transaction changes nothing', async () => {
    const { user, hb, conv1 } = await seededUser();
    const keys = await lc.storageKeys(user.id);
    const counts = await rowCounts(pool, user.id);
    const conv = await conversation(user, conv1);

    const original = lc.jobs.sendDeleteFile.bind(lc.jobs);
    lc.jobs.sendDeleteFile = () => Promise.reject(new Error('queue unavailable'));
    try {
      const res = await lc.del(user, hb.document.id);
      expect(res.status).toBe(500);
    } finally {
      lc.jobs.sendDeleteFile = original;
    }

    expect(await rowCounts(pool, user.id)).toEqual(counts);
    expect(await conversation(user, conv1)).toEqual(conv);
    expect(await lc.storageKeys(user.id)).toEqual(keys);
    expect(await queuedDeleteKeys(pool, keys)).toEqual([]);
    const onDisk = await listObjectKeys(lc.storage);
    for (const k of keys) expect(onDisk).toContain(k);

    // And it succeeds once the cause is gone.
    expect((await lc.del(user, hb.document.id)).status).toBe(200);
  });

  it('unknown, malformed or already deleted ids are 404; no session is 401; a foreign origin is 403', async () => {
    const user = await lc.signup();
    const doc = await lc.upload(user, handbook);
    expect((await lc.del(user, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await lc.del(user, 'not-a-uuid')).status).toBe(404);
    const noSession = await request(lc.app)
      .delete(`/api/documents/${doc.document.id}`)
      .set('Origin', APP_ORIGIN);
    expect(noSession.status).toBe(401);
    const foreign = await request(lc.app)
      .delete(`/api/documents/${doc.document.id}`)
      .set('Origin', 'https://evil.example')
      .set('Cookie', user.cookie);
    expect(foreign.status).toBe(403);
    expect((await rowCounts(pool, user.id)).documents).toBe(1);
    expect((await lc.del(user, doc.document.id)).status).toBe(200);
    expect((await lc.del(user, doc.document.id)).status).toBe(404);
  });
});

describe('isolation (RLS)', () => {
  it("another user's document is 404 to delete and stays intact", async () => {
    const a = await seededUser();
    const b = await lc.signup();
    const before = await rowCounts(pool, a.user.id);
    const res = await lc.del(b, a.hb.document.id);
    expect(res.status).toBe(404);
    expect(await rowCounts(pool, a.user.id)).toEqual(before);
    expect((await conversation(a.user, a.conv1)).messages[1]?.outcome).toBe('answered');
  });

  it("deleting a document never redacts another user's answers or questions, even quoting the same text", async () => {
    const a = await seededUser();
    const b = await seededUser();
    const aBefore = await conversation(a.user, a.conv1);
    expect((await lc.del(b.user, b.hb.document.id)).body).toEqual({
      redactedAnswers: 2,
      redactedQuestions: 1,
    });
    expect(await conversation(a.user, a.conv1)).toEqual(aBefore);
    expect(aBefore.messages[2]?.content).toBe(Q_QUOTE);
    expect((await rowCounts(pool, a.user.id)).documents).toBe(2);
  });
});

describe('concurrency', () => {
  it('deleted while an answer is generated: answer saved redacted, quoting question redacted at save', async () => {
    const user = await lc.signup();
    const hb = await lc.ready(user, handbook);
    let deleted: number | undefined;
    lc.llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        'Damaged deliveries are put on hold.',
        [citeText(call.passages, 'damaged pallets')],
      ]);
      deleted = (await lc.del(user, hb.document.id)).status;
      return answer;
    };
    const body = await lc.askOk(user, Q_QUOTE);
    expect(deleted).toBe(200);
    expect(body.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_deleted',
      content: DELETED_NOTICE,
      citations: [],
    });
    expect(body.question).toMatchObject({
      content: QUESTION_NOTICE,
      redactionReason: 'source_deleted',
    });
    expect(body.conversation.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(await findText(pool, user.id, 'damaged pallets')).toEqual([]);
  });

  it('deleted while an answer citing ANOTHER document is generated: that answer is saved normally', async () => {
    const user = await lc.signup();
    const hb = await lc.ready(user, handbook);
    await lc.ready(user, priceList);
    lc.llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        'It costs 276.00 euros.',
        [citeText(call.passages, 'Freshwater pressure pump')],
      ]);
      expect((await lc.del(user, hb.document.id)).status).toBe(200);
      return answer;
    };
    const body = await lc.askOk(user, Q_PRICE);
    expect(body.answer).toMatchObject({ outcome: 'answered' });
    expect(body.answer.citations).toHaveLength(1);
    expect(body.question.content).toBe(Q_PRICE);
  });

  it('a deletion waits for an exchange being saved, then redacts it', async () => {
    const user = await lc.signup();
    const hb = await lc.ready(user, handbook);
    const chunk = await withUser(pool, user.id, async ({ client }) => {
      const { rows } = await client.query<{
        id: string;
        version_id: string;
        page_start: number;
        text: string;
      }>(
        `SELECT c.id, c.version_id, c.page_start, b.text FROM chunks c
           JOIN chunk_blocks b ON b.chunk_id = c.id
          WHERE c.document_id = $1 AND b.text LIKE '%damaged pallets%' LIMIT 1`,
        [hb.document.id],
      );
      return rows[0] as { id: string; version_id: string; page_start: number; text: string };
    });

    let saved!: () => void;
    const savedSignal = new Promise<void>((r) => (saved = r));
    const save = withUser(pool, user.id, async (tx) => {
      const out = await saveExchange(tx, null, Q_QUOTE, {
        outcome: 'answered',
        content: 'Damaged deliveries are put on hold. [1]',
        missing: [],
        removedClaims: 0,
        citations: [
          {
            chunkId: chunk.id,
            documentId: hb.document.id,
            versionId: chunk.version_id,
            versionNo: 1,
            documentTitle: 'handbook',
            blockStart: 0,
            blockEnd: 0,
            pageStart: chunk.page_start,
            pageEnd: chunk.page_start,
            quotedText: chunk.text,
          },
        ],
        retrievalMeta: null,
      });
      saved();
      // Hold the transaction (and its locks) open while the deletion is attempted.
      await new Promise((r) => setTimeout(r, 400));
      return out;
    });
    await savedSignal;
    let deletionDone = false;
    const deletion = lc.del(user, hb.document.id).then((r) => {
      deletionDone = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(deletionDone).toBe(false); // blocked behind the save
    const exchange = await save;
    expect(exchange?.answer.outcome).toBe('answered'); // committed before the deletion ran
    expect((await deletion).body).toEqual({ redactedAnswers: 1, redactedQuestions: 1 });

    const conv = await conversation(user, exchange?.conversation.id as string);
    expect(conv.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(conv.messages.map((m) => m.content)).toEqual([QUESTION_NOTICE, DELETED_NOTICE]);
    expect(await findText(pool, user.id, 'damaged pallets')).toEqual([]);
  });

  it('deleted during ingestion: nothing is activated and nothing is left behind', async () => {
    const user = await lc.signup();
    const up = await lc.upload(user, handbook);
    const [key] = await lc.storageKeys(user.id);
    let status: number | undefined;
    lc.embedder.beforeReturn = async () => {
      lc.embedder.beforeReturn = null;
      status = (await lc.del(user, up.document.id)).status;
    };
    expect(await lc.ingest(user.id, up.version.id)).toBe('not_activated');
    expect(status).toBe(200);
    expect(await rowCounts(pool, user.id)).toMatchObject({
      documents: 0,
      versions: 0,
      chunks: 0,
      blocks: 0,
    });
    expect(await queuedDeleteKeys(pool, [key as string])).toEqual([key]);
  });

  it('activation of a replacement racing a deletion: whichever wins, nothing survives', async () => {
    for (let round = 0; round < 3; round++) {
      const user = await lc.signup();
      const v1 = await lc.ready(user, handbook);
      const v2 = await lc.upload(user, handbook, v1.document.id);
      const keys = await lc.storageKeys(user.id);
      const [ingest, del] = await Promise.all([
        lc.ingest(user.id, v2.version.id),
        lc.del(user, v1.document.id),
      ]);
      expect(['ready', 'not_activated', 'skipped']).toContain(ingest);
      expect(del.status).toBe(200);
      expect(await rowCounts(pool, user.id)).toMatchObject({
        documents: 0,
        versions: 0,
        chunks: 0,
        blocks: 0,
      });
      expect(await queuedDeleteKeys(pool, keys)).toEqual([...keys].sort());
    }
  });

  it('two concurrent deletions: one succeeds, the other is 404', async () => {
    const user = await lc.signup();
    const doc = await lc.ready(user, handbook);
    const results = await Promise.all([
      lc.del(user, doc.document.id),
      lc.del(user, doc.document.id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
  });

  it('a new version uploaded concurrently with deletion: either rejected (404, file removed) or deleted with it', async () => {
    const own = await Lifecycle.start(pool);
    try {
      const user = await own.signup();
      const doc = await own.ready(user, handbook);
      const [up, del] = await Promise.all([
        request(own.app)
          .post(`/api/documents/${doc.document.id}/versions`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', user.cookie)
          .attach('file', handbook, 'v2.pdf'),
        own.del(user, doc.document.id),
      ]);
      expect(del.status).toBe(200);
      expect([201, 404]).toContain(up.status);
      expect((await rowCounts(pool, user.id)).versions).toBe(0);
      // Every file this storage holds is either already gone or queued for deletion.
      const onDisk = await listObjectKeys(own.storage);
      expect(await queuedDeleteKeys(pool, onDisk)).toEqual(onDisk);
      await own.runDeleteFiles(onDisk);
      expect(await listObjectKeys(own.storage)).toEqual([]);
    } finally {
      await own.stop();
    }
  });
});

describe('identifiers (M6 follow-up)', () => {
  it('a question naming an identifier of the deleted document is redacted; one naming another identifier is kept', async () => {
    const user = await lc.signup();
    await lc.ready(user, handbook);
    const pl = await lc.ready(user, priceList);
    lc.answerCiting('Freshwater pressure pump', 'It costs 276.00 euros.');
    const named = await lc.askOk(user, Q_PRICE_ID);
    lc.llm.onGenerate = () => Promise.resolve(reply('STATUS: NOT_FOUND\nMISSING:\n'));
    const other = await lc.askOk(user, 'Was order ORD-55821 placed on hold?');

    expect((await lc.del(user, pl.document.id)).body).toEqual({
      redactedAnswers: 1,
      redactedQuestions: 1,
    });
    const gone = await conversation(user, named.conversation.id);
    expect(gone.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(gone.messages.map((m) => m.content)).toEqual([QUESTION_NOTICE, DELETED_NOTICE]);
    const kept = await conversation(user, other.conversation.id);
    expect(kept.title).toBe('Was order ORD-55821 placed on hold?');
    expect(kept.messages[0]?.content).toBe('Was order ORD-55821 placed on hold?');
    // Not found (no document has that order), but not redacted: it never cited the price list.
    expect(kept.messages[1]?.outcome).toBe('not_found');
    expect(await findText(pool, user.id, 'PMP-3300')).toEqual([]);
  });

  it('deleted while an answer is generated: a question naming one of its identifiers is redacted at save', async () => {
    const user = await lc.signup();
    const pl = await lc.ready(user, priceList);
    lc.llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        'It costs 276.00 euros.',
        [citeText(call.passages, 'Freshwater pressure pump')],
      ]);
      expect((await lc.del(user, pl.document.id)).status).toBe(200);
      return answer;
    };
    const body = await lc.askOk(user, Q_PRICE_ID);
    expect(body.answer).toMatchObject({ outcome: 'redacted', redactionReason: 'source_deleted' });
    expect(body.question).toMatchObject({
      content: QUESTION_NOTICE,
      redactionReason: 'source_deleted',
    });
    expect(body.conversation.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(await findText(pool, user.id, 'PMP-3300')).toEqual([]);
  });
});

describe('in-flight deletion safeguard (M6 follow-up)', () => {
  const notFound = {
    outcome: 'not_found' as const,
    content: 'Not found.',
    missing: ['the delivery terms of ORD-55821'],
    removedClaims: 0,
    citations: [],
    retrievalMeta: null,
  };

  it('deleted before retrieval, so never retrieved: the question is redacted, the answer saved', async () => {
    const user = await lc.signup();
    const hb = await lc.ready(user, handbook);
    await lc.ready(user, priceList);
    lc.answerCiting('Freshwater pressure pump', 'It costs 276.00 euros.');
    const first = await lc.askOk(user, Q_PRICE);

    let deleted: number | undefined;
    const rewrite = lc.llm.onRewrite;
    // The rewrite runs before retrieval: the handbook is gone by the time passages are searched.
    lc.llm.onRewrite = async () => {
      deleted = (await lc.del(user, hb.document.id)).status;
      return { text: Q_PRICE, stopReason: 'end_turn' };
    };
    let body;
    try {
      body = await lc.askOk(user, 'And how many are in stock?', first.conversation.id);
    } finally {
      lc.llm.onRewrite = rewrite;
    }
    expect(deleted).toBe(200);
    // Whether the question quoted the handbook can no longer be checked: it is redacted.
    expect(body.question).toMatchObject({
      content: QUESTION_NOTICE,
      redactionReason: 'source_deleted',
    });
    // The answer used only the price list, which still exists.
    expect(body.answer).toMatchObject({ outcome: 'answered', redactionReason: null });
    expect(body.answer.citations).toHaveLength(1);
    // An existing conversation keeps its title (its first question was scanned by the deletion).
    expect(body.conversation.title).toBe(Q_PRICE);
  });

  async function saveNotFound(user: TestUser, question: string, atStart: string[], sources = []) {
    return withUser(pool, user.id, (tx) =>
      saveExchange(tx, null, question, notFound, sources, atStart),
    );
  }

  it('a document present at the start and deleted before the save, not retrieved: question, title and missing items redacted', async () => {
    const user = await lc.signup();
    const kept = await lc.ready(user, priceList);
    const gone = await lc.upload(user, handbook);
    expect((await lc.del(user, gone.document.id)).status).toBe(200);
    const saved = await saveNotFound(user, 'Was ORD-55821 delivered?', [
      kept.document.id,
      gone.document.id,
    ]);
    expect(saved?.question).toMatchObject({
      content: QUESTION_NOTICE,
      redactionReason: 'source_deleted',
    });
    expect(saved?.conversation.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(saved?.answer).toMatchObject({ outcome: 'not_found', missingInfo: [] });
  });

  it('no deletion, or a document created after the ask started: nothing changes', async () => {
    const user = await lc.signup();
    const kept = await lc.ready(user, priceList);
    const later = await lc.upload(user, handbook);
    expect((await lc.del(user, later.document.id)).status).toBe(200);
    // `later` was not among the documents at the start of the ask.
    const saved = await saveNotFound(user, 'Was ORD-55821 delivered?', [kept.document.id]);
    expect(saved?.question).toMatchObject({
      content: 'Was ORD-55821 delivered?',
      redactionReason: null,
    });
    expect(saved?.conversation.title).toBe('Was ORD-55821 delivered?');
    expect(saved?.answer.missingInfo).toEqual(['the delivery terms of ORD-55821']);
  });

  it('a deleted document that was retrieved is checked by its passages instead: a non-quoting question is kept', async () => {
    const user = await lc.signup();
    const gone = await lc.ready(user, handbook);
    const c = await withUser(pool, user.id, async ({ client }) => {
      const { rows } = await client.query<{ version_id: string; content: string }>(
        'SELECT version_id, content FROM chunks WHERE document_id = $1 LIMIT 1',
        [gone.document.id],
      );
      return rows[0] as { version_id: string; content: string };
    });
    expect((await lc.del(user, gone.document.id)).status).toBe(200);
    const saved = await withUser(pool, user.id, (tx) =>
      saveExchange(
        tx,
        null,
        'Was ORD-55821 delivered?',
        notFound,
        [{ documentId: gone.document.id, versionId: c.version_id, text: c.content }],
        [gone.document.id],
      ),
    );
    expect(saved?.question).toMatchObject({
      content: 'Was ORD-55821 delivered?',
      redactionReason: null,
    });
  });
});

describe('logging', () => {
  it('deletion and redacting activation log ids and counts only, never text or titles', async () => {
    const { logger, lines } = memoryLogger();
    const own = await Lifecycle.start(pool, logger);
    try {
      const user = await own.signup();
      const v1 = await own.ready(user, handbook, undefined, 'secret-title.pdf');
      own.answerCiting('damaged pallets');
      await own.askOk(user, Q_QUOTE);
      const v2 = await own.upload(user, priceList, v1.document.id);
      expect(await own.ingest(user.id, v2.version.id)).toBe('ready');
      expect((await own.del(user, v1.document.id)).status).toBe(200);
      const text = JSON.stringify(lines()).toLowerCase();
      expect(text).toContain('document deleted');
      for (const secret of ['damaged pallets', 'secret-title', 'freshwater', 'purchasing team']) {
        expect(text).not.toContain(secret);
      }
    } finally {
      await own.stop();
    }
  });
});
