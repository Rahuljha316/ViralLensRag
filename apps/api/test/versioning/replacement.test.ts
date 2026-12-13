// M6: document replacement lifecycle (PLAN.md §11) on the real pipeline: upload a new version,
// ingest it, and check the atomic switch-over, redaction (answers, and questions quoting text the
// new version dropped), rollback, and answers racing the activation. No provider is called.
import type { Conversation } from '@app/shared';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { REDACTED_CONVERSATION_TITLE } from '../../src/modules/documents/redaction.js';
import { reply } from '../helpers/chat.js';
import { runtimePool } from '../helpers/db.js';
import { buildPdf, lines, readFixture } from '../helpers/ingestion.js';
import type { TestUser } from '../helpers/http.js';
import {
  Lifecycle,
  citeText,
  findText,
  queuedDeleteKeys,
  rowCounts,
} from '../helpers/lifecycle.js';

const S_KEEP =
  'Every visitor must sign the register at the front desk before entering the warehouse.';
const S_DROP =
  'Employees may carry over at most five unused vacation days into the next calendar year.';
const S_NEW =
  'Employees may carry over at most ten unused vacation days into the next calendar year.';
const Q_KEEP = `${S_KEEP.slice(0, -1)}?`;
const Q_DROP = `${S_DROP.slice(0, -1)}?`;

const ANSWER_NOTICE =
  "This answer cited an earlier version of 'policy' that has since been replaced. Ask again to get an answer from the current version.";
const QUESTION_NOTICE =
  'This question quoted text from an earlier version of a document that has since been replaced, so it was removed.';

let pool: pg.Pool;
let lc: Lifecycle;
let v1Pdf: Buffer;
let v2Pdf: Buffer;

beforeAll(async () => {
  pool = runtimePool(10);
  lc = await Lifecycle.start(pool);
  v1Pdf = await buildPdf([{ texts: lines([S_KEEP, S_DROP]) }]);
  v2Pdf = await buildPdf([{ texts: lines([S_KEEP, S_NEW]) }]);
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

const cites = (needle: string) => {
  lc.answerCiting(needle);
};

async function versionRows(userId: string) {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<{
      id: string;
      version_no: number;
      status: string;
      storage_key: string | null;
      chunks: number;
    }>(
      `SELECT v.id, v.version_no, v.status, v.storage_key,
              (SELECT count(*) FROM chunks c WHERE c.version_id = v.id)::int AS chunks
         FROM document_versions v ORDER BY v.version_no`,
    );
    return rows;
  });
}

/** A user with policy v1, answered twice: once quoting kept text, once quoting dropped text. */
async function policyUser() {
  const user = await lc.signup();
  const v1 = await lc.ready(user, v1Pdf, undefined, 'policy.pdf');
  cites('register');
  const keep = await lc.askOk(user, Q_KEEP);
  cites('five unused');
  const drop = await lc.askOk(user, Q_DROP);
  expect([keep.answer.outcome, drop.answer.outcome]).toEqual(['answered', 'answered']);
  return { user, v1, keep: keep.conversation.id, drop: drop.conversation.id };
}

describe('replacement switches the searchable version atomically', () => {
  it('only the new version is searchable; old chunks, file and citing answers are gone', async () => {
    const { user, v1, keep, drop } = await policyUser();
    const [v1Key] = await lc.storageKeys(user.id);
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    // Before activation: the new version is invisible, the old one still answers.
    expect((await conversation(user, keep)).messages[1]?.outcome).toBe('answered');
    expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');

    const versions = await versionRows(user.id);
    expect(versions.map((v) => [v.version_no, v.status, v.storage_key === null])).toEqual([
      [1, 'superseded', true],
      [2, 'ready', false],
    ]);
    expect(versions[0]?.chunks).toBe(0);
    expect(versions[1]?.chunks).toBeGreaterThan(0);
    expect(await queuedDeleteKeys(pool, [v1Key as string])).toEqual([v1Key]);

    // Answers citing v1 are redacted; the question quoting text v2 still has is kept, the one
    // quoting text v2 dropped is redacted (and so is the conversation title taken from it).
    const k = await conversation(user, keep);
    expect(k.title).toBe(Q_KEEP);
    expect(k.messages.map((m) => [m.content, m.redactionReason])).toEqual([
      [Q_KEEP, null],
      [ANSWER_NOTICE, 'source_replaced'],
    ]);
    const d = await conversation(user, drop);
    expect(d.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(d.messages.map((m) => [m.content, m.redactionReason])).toEqual([
      [QUESTION_NOTICE, 'source_replaced'],
      [ANSWER_NOTICE, 'source_replaced'],
    ]);
    expect(await rowCounts(pool, user.id)).toMatchObject({ citations: 0 });
    expect(await findText(pool, user.id, 'five unused')).toEqual([]);

    // A new question is answered from v2 only.
    cites('ten unused');
    const again = await lc.askOk(user, 'Employees carry over unused vacation days?');
    expect(again.answer.citations.map((c) => [c.versionId, c.versionNo])).toEqual([
      [v2.version.id, 2],
    ]);
    const sent = lc.llm.generations.at(-1)?.passages ?? [];
    expect(sent.every((p) => p.title.includes('· v2 ·'))).toBe(true);
  });

  it('a second replacement supersedes the first; only the latest version stays searchable', async () => {
    const { user, v1 } = await policyUser();
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');
    const v3 = await lc.upload(user, v1Pdf, v1.document.id);
    expect(await lc.ingest(user.id, v3.version.id)).toBe('ready');
    const versions = await versionRows(user.id);
    expect(versions.map((v) => [v.version_no, v.status, v.chunks > 0])).toEqual([
      [1, 'superseded', false],
      [2, 'superseded', false],
      [3, 'ready', true],
    ]);
    expect(versions.filter((v) => v.storage_key !== null)).toHaveLength(1);
  });

  it('a newer upload cancels a pending replacement; the cancelled one never activates', async () => {
    const { user, v1 } = await policyUser();
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    const v3 = await lc.upload(user, v2Pdf, v1.document.id);
    expect(await lc.ingest(user.id, v2.version.id)).toBe('skipped');
    expect(await lc.ingest(user.id, v3.version.id)).toBe('ready');
    expect((await versionRows(user.id)).map((v) => v.status)).toEqual([
      'superseded',
      'cancelled',
      'ready',
    ]);
  });
});

describe('failed replacement and rollback', () => {
  it('a replacement that fails processing changes nothing that is searchable or saved', async () => {
    const { user, v1, keep, drop } = await policyUser();
    const before = [await conversation(user, keep), await conversation(user, drop)];
    const v2 = await lc.upload(user, await readFixture('scanned.pdf'), v1.document.id);
    expect(await lc.ingest(user.id, v2.version.id)).toBe('failed');
    expect([await conversation(user, keep), await conversation(user, drop)]).toEqual(before);
    expect((await versionRows(user.id)).map((v) => [v.status, v.chunks > 0])).toEqual([
      ['ready', true],
      ['failed', false],
    ]);
  });

  it('a failure inside the activation transaction rolls all of it back; a retry then succeeds', async () => {
    const { user, v1, keep, drop } = await policyUser();
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    const before = [await conversation(user, keep), await conversation(user, drop)];
    const counts = await rowCounts(pool, user.id);

    // The last step of activation (queueing the old file's deletion) fails.
    const original = lc.jobs.sendDeleteFile.bind(lc.jobs);
    lc.jobs.sendDeleteFile = () => Promise.reject(new Error('queue unavailable'));
    try {
      await expect(lc.ingest(user.id, v2.version.id)).rejects.toThrow('queue unavailable');
    } finally {
      lc.jobs.sendDeleteFile = original;
    }
    // Nothing of the activation happened: no new chunks, no redaction, v1 still current.
    expect(await rowCounts(pool, user.id)).toEqual(counts);
    expect([await conversation(user, keep), await conversation(user, drop)]).toEqual(before);
    expect((await versionRows(user.id)).map((v) => v.status)).toEqual(['ready', 'processing']);

    // pg-boss retries the job: it activates cleanly.
    expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');
    expect((await conversation(user, drop)).messages[0]?.content).toBe(QUESTION_NOTICE);
  });
});

describe('answers racing an activation', () => {
  it('generated from v1, saved after v2 activated: answer redacted; question quoting dropped text redacted at save', async () => {
    const user = await lc.signup();
    const v1 = await lc.ready(user, v1Pdf, undefined, 'policy.pdf');
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    lc.llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        'At most five days.',
        [citeText(call.passages, 'five unused')],
      ]);
      expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');
      return answer;
    };
    const body = await lc.askOk(user, Q_DROP);
    expect(body.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_replaced',
      content: ANSWER_NOTICE,
    });
    expect(body.question).toMatchObject({
      content: QUESTION_NOTICE,
      redactionReason: 'source_replaced',
    });
    expect(body.conversation.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(await findText(pool, user.id, 'five unused')).toEqual([]);
  });

  it('generated from v1, saved after v2 activated: a question quoting text v2 still has is kept', async () => {
    const user = await lc.signup();
    const v1 = await lc.ready(user, v1Pdf, undefined, 'policy.pdf');
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    lc.llm.onGenerate = async (call) => {
      const answer = reply('STATUS: ANSWERED\n', [
        'Visitors sign the register.',
        [citeText(call.passages, 'register')],
      ]);
      expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');
      return answer;
    };
    const body = await lc.askOk(user, Q_KEEP);
    expect(body.answer).toMatchObject({ outcome: 'redacted', redactionReason: 'source_replaced' });
    expect(body.question).toMatchObject({ content: Q_KEEP, redactionReason: null });
    expect(body.conversation.title).toBe(Q_KEEP);
  });

  it('concurrent activations of the same version activate one copy', async () => {
    const user = await lc.signup();
    const v1 = await lc.ready(user, v1Pdf);
    const v2 = await lc.upload(user, v2Pdf, v1.document.id);
    const outcomes = await Promise.all([
      lc.ingest(user.id, v2.version.id),
      lc.ingest(user.id, v2.version.id),
    ]);
    expect(outcomes.filter((o) => o === 'ready')).toHaveLength(1);
    const versions = await versionRows(user.id);
    expect(versions.map((v) => v.status)).toEqual(['superseded', 'ready']);
    const distinct = await withUser(pool, user.id, async ({ client }) => {
      const { rows } = await client.query<{ n: number; d: number }>(
        `SELECT count(*)::int AS n, count(DISTINCT ordinal)::int AS d FROM chunks
          WHERE version_id = $1`,
        [v2.version.id],
      );
      return rows[0];
    });
    expect(distinct?.n).toBe(distinct?.d);
  });
});

describe('identifiers (M6 follow-up)', () => {
  const S_INVOICE = 'Invoice INV-2024-00817 was approved by the finance office.';
  const S_HOTLINE = 'The supplier hotline is +1 555 123 4567.';
  const Q_INVOICE = 'Was invoice INV-2024-00817 approved by the finance office?';
  // Retrievable (every term is in the document); its only overlap with v1 is the phone number.
  const Q_HOTLINE = 'Is the supplier hotline 555 123 4567?';
  let idsV1: Buffer;
  let idsV2: Buffer;
  beforeAll(async () => {
    idsV1 = await buildPdf([{ texts: lines([S_KEEP, S_INVOICE, S_HOTLINE]) }]);
    // The invoice is dropped; the hotline is kept.
    idsV2 = await buildPdf([{ texts: lines([S_KEEP, S_HOTLINE]) }]);
  });

  it('a question naming an identifier the new version dropped is redacted; one it still has is kept', async () => {
    const user = await lc.signup();
    const v1 = await lc.ready(user, idsV1, undefined, 'policy.pdf');
    lc.llm.onGenerate = () => Promise.resolve(reply('STATUS: NOT_FOUND\nMISSING:\n'));
    const dropped = await lc.askOk(user, Q_INVOICE);
    const kept = await lc.askOk(user, Q_HOTLINE);
    const v2 = await lc.upload(user, idsV2, v1.document.id);
    expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');

    const d = await conversation(user, dropped.conversation.id);
    expect(d.title).toBe(REDACTED_CONVERSATION_TITLE);
    expect(d.messages[0]).toMatchObject({
      content: QUESTION_NOTICE,
      redactionReason: 'source_replaced',
    });
    const k = await conversation(user, kept.conversation.id);
    expect(k.title).toBe(Q_HOTLINE);
    expect(k.messages[0]).toMatchObject({ content: Q_HOTLINE, redactionReason: null });
    expect(await findText(pool, user.id, '00817')).toEqual([]);
  });

  it('generated from v1, saved after v2 activated: the same rule applies at save', async () => {
    for (const [question, redacted] of [
      [Q_INVOICE, true],
      [Q_HOTLINE, false],
    ] as const) {
      const user = await lc.signup();
      const v1 = await lc.ready(user, idsV1, undefined, 'policy.pdf');
      const v2 = await lc.upload(user, idsV2, v1.document.id);
      lc.llm.onGenerate = async (call) => {
        const answer = reply('STATUS: ANSWERED\n', [
          'The documents say so.',
          [citeText(call.passages, 'hotline')],
        ]);
        expect(await lc.ingest(user.id, v2.version.id)).toBe('ready');
        return answer;
      };
      const body = await lc.askOk(user, question);
      expect(body.answer).toMatchObject({
        outcome: 'redacted',
        redactionReason: 'source_replaced',
      });
      expect(body.question).toMatchObject(
        redacted
          ? { content: QUESTION_NOTICE, redactionReason: 'source_replaced' }
          : { content: question, redactionReason: null },
      );
    }
  });
});
