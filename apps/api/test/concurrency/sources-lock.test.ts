// M6 follow-up: the per-user sources lock under real concurrency. Saves take it shared before any
// row lock; deletion, activation and reconcile cleanup take it exclusive before any row lock. These
// tests race them (no deadlock, nothing citing or quoting removed text saved unredacted) and hold
// the exclusive lock open to show that a waiting save has not locked its conversation row yet.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { createLogger } from '../../src/logger.js';
import {
  saveExchange,
  type AnswerDraft,
  type SavedExchange,
  type SourceText,
} from '../../src/modules/chat/repository.js';
import { REDACTED_CONVERSATION_TITLE } from '../../src/modules/documents/redaction.js';
import { runReconcile } from '../../src/modules/jobs/reconcile.js';
import { seedDocument } from '../helpers/chat.js';
import { createUser, runtimePool } from '../helpers/db.js';
import type { TestUser } from '../helpers/http.js';
import { fakeVector, readFixture } from '../helpers/ingestion.js';
import { HANDBOOK_SENTENCE, Lifecycle, findText } from '../helpers/lifecycle.js';

const DELETED_QUESTION =
  'This question quoted text from a document that has since been deleted, so it was removed.';
const DELETED_ANSWER = 'This answer cited a document that has since been deleted.';
/** Pastes a whole sentence of the handbook. */
const Q_QUOTE = `${HANDBOOK_SENTENCE.slice(0, -1)}?`;
/** Does not quote the handbook: a conversation titled by it is never touched by redaction. */
const Q_HOLD = 'Which deliveries are placed on hold?';
const HOUR = 3600_000;

let pool: pg.Pool;
let lc: Lifecycle;
let handbook: Buffer;

beforeAll(async () => {
  pool = runtimePool(12);
  lc = await Lifecycle.start(pool);
  handbook = await readFixture('text-heavy.pdf');
});
afterAll(async () => {
  await lc.stop();
  await pool.end();
});

interface Cited {
  documentId: string;
  versionId: string;
  chunkId: string;
  pageStart: number;
  text: string;
}

/** A chunk of the user's document whose block contains `needle`. */
async function chunkWith(userId: string, documentId: string, needle: string): Promise<Cited> {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<Cited>(
      `SELECT c.document_id AS "documentId", c.version_id AS "versionId", c.id AS "chunkId",
              c.page_start AS "pageStart", b.text
         FROM chunks c JOIN chunk_blocks b ON b.chunk_id = c.id
        WHERE c.document_id = $1 AND b.text LIKE $2 LIMIT 1`,
      [documentId, `%${needle}%`],
    );
    expect(rows).toHaveLength(1);
    return rows[0] as Cited;
  });
}

function draftCiting(c: Cited, title: string, versionNo = 1): AnswerDraft {
  return {
    outcome: 'answered',
    content: 'The documents say so. [1]',
    missing: [],
    removedClaims: 0,
    citations: [
      {
        chunkId: c.chunkId,
        documentId: c.documentId,
        versionId: c.versionId,
        versionNo,
        documentTitle: title,
        blockStart: 0,
        blockEnd: 0,
        pageStart: c.pageStart,
        pageEnd: c.pageStart,
        quotedText: c.text,
      },
    ],
    retrievalMeta: null,
  };
}

const sourcesOf = (c: Cited): SourceText[] => [
  { documentId: c.documentId, versionId: c.versionId, text: c.text },
];

/** saveExchange in its own transaction, as the ask pipeline runs it. */
function save(
  userId: string,
  conversationId: string,
  question: string,
  c: Cited,
  title: string,
): Promise<SavedExchange | null> {
  return withUser(pool, userId, (tx) =>
    saveExchange(tx, conversationId, question, draftCiting(c, title), sourcesOf(c), [c.documentId]),
  );
}

/**
 * Makes the next `sendDeleteFile` whose key satisfies `match` wait until released. Deletion,
 * activation and reconcile cleanup queue file deletions as their last step, so a held call keeps
 * their transaction, and its exclusive sources lock, open.
 */
function holdDeleteFile(match: (storageKey: string) => boolean = () => true) {
  const original = lc.jobs.sendDeleteFile.bind(lc.jobs);
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  let held = false;
  lc.jobs.sendDeleteFile = async (tx, data) => {
    if (!held && match(data.storageKey)) {
      held = true;
      entered();
      await released;
    }
    return original(tx, data);
  };
  return {
    inside,
    release: () => {
      release();
      lc.jobs.sendDeleteFile = original;
    },
  };
}

/** Whether `p` is still pending after `ms`. */
async function stillPending(p: Promise<unknown>, ms = 250): Promise<boolean> {
  const timeout = Symbol('pending');
  const winner = await Promise.race([
    p.then(
      () => null,
      () => null,
    ),
    new Promise((r) => {
      setTimeout(() => {
        r(timeout);
      }, ms);
    }),
  ]);
  return winner === timeout;
}

/** From a third connection: can the conversation row be locked right now (FOR UPDATE NOWAIT)? */
async function conversationRowFree(userId: string, conversationId: string): Promise<boolean> {
  try {
    await withUser(pool, userId, ({ client }) =>
      client.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE NOWAIT', [
        conversationId,
      ]),
    );
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === '55P03') return false; // lock_not_available
    throw err;
  }
}

async function conversationState(userId: string, conversationId: string) {
  return withUser(pool, userId, async ({ client }) => {
    const conv = await client.query<{ title: string }>(
      'SELECT title FROM conversations WHERE id = $1',
      [conversationId],
    );
    const messages = await client.query<{
      role: string;
      content: string;
      outcome: string | null;
      redaction_reason: string | null;
    }>(
      `SELECT role, content, outcome, redaction_reason FROM messages
        WHERE conversation_id = $1
        ORDER BY created_at, CASE role WHEN 'user' THEN 0 ELSE 1 END, id`,
      [conversationId],
    );
    const cites = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM citations c JOIN messages m ON m.id = c.message_id
        WHERE m.conversation_id = $1`,
      [conversationId],
    );
    return { title: conv.rows[0]?.title, messages: messages.rows, citations: cites.rows[0]?.n };
  });
}

describe('deletion against a save into an existing conversation', () => {
  it('raced repeatedly: never a deadlock; the title, every question and every answer end redacted', async () => {
    for (let round = 0; round < 6; round++) {
      const user: TestUser = await lc.signup();
      const hb = await lc.ready(user, handbook);
      // The conversation's title quotes the handbook, so the deletion must update the conversation
      // row, which the save locks FOR UPDATE: the pair that deadlocks without the sources lock.
      lc.answerCiting('damaged pallets');
      const first = await lc.askOk(user, Q_QUOTE);
      expect(first.conversation.title).toContain('damaged pallets');
      const c = await chunkWith(user.id, hb.document.id, 'damaged pallets');

      const [saved, del] = await Promise.all([
        save(user.id, first.conversation.id, Q_QUOTE, c, 'handbook'),
        lc.del(user, hb.document.id).then((r) => r),
      ]);
      expect(del.status).toBe(200);
      expect(saved).not.toBeNull();

      const state = await conversationState(user.id, first.conversation.id);
      expect(state.title).toBe(REDACTED_CONVERSATION_TITLE);
      expect(state.messages).toHaveLength(4);
      for (const m of state.messages) {
        if (m.role === 'user') {
          expect(m).toMatchObject({
            content: DELETED_QUESTION,
            redaction_reason: 'source_deleted',
          });
        } else {
          expect(m).toMatchObject({ content: DELETED_ANSWER, outcome: 'redacted' });
        }
      }
      expect(state.citations).toBe(0);
      expect(await findText(pool, user.id, 'damaged pallets')).toEqual([]);
    }
  });
});

describe('a save arriving while the exclusive sources lock is held', () => {
  it('during a deletion: it waits without locking its conversation, then is saved redacted', async () => {
    const user = await lc.signup();
    const hb = await lc.ready(user, handbook);
    lc.answerCiting('damaged pallets');
    const first = await lc.askOk(user, Q_HOLD);
    const convId = first.conversation.id;
    const c = await chunkWith(user.id, hb.document.id, 'damaged pallets');

    const hold = holdDeleteFile();
    const del = lc.del(user, hb.document.id).then((r) => r);
    await hold.inside; // the deletion has redacted and holds the exclusive lock
    let pending: Promise<SavedExchange | null> | undefined;
    try {
      pending = save(user.id, convId, Q_QUOTE, c, 'handbook');
      expect(await stillPending(pending)).toBe(true);
      // The waiting save has not locked the conversation: it waits on the sources lock first.
      expect(await conversationRowFree(user.id, convId)).toBe(true);
    } finally {
      hold.release();
    }
    expect((await del).status).toBe(200);
    const saved = await pending;

    expect(saved?.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_deleted',
      citations: [],
    });
    expect(saved?.question).toMatchObject({
      content: DELETED_QUESTION,
      redactionReason: 'source_deleted',
    });
    expect((await conversationState(user.id, convId)).citations).toBe(0);
    expect(await findText(pool, user.id, 'damaged pallets')).toEqual([]);
  });

  it('during an activation: it waits without locking its conversation, then sees the new version', async () => {
    const user = await lc.signup();
    const v1 = await lc.ready(user, handbook, undefined, 'handbook.pdf');
    lc.answerCiting('damaged pallets');
    const first = await lc.askOk(user, Q_HOLD);
    const convId = first.conversation.id;
    const c = await chunkWith(user.id, v1.document.id, 'damaged pallets');
    // The same file again: the new version still contains every sentence.
    const v2 = await lc.upload(user, handbook, v1.document.id);

    const hold = holdDeleteFile();
    const ingest = lc.ingest(user.id, v2.version.id);
    await hold.inside; // activation is at its last step and holds the exclusive lock
    let pending: Promise<SavedExchange | null> | undefined;
    try {
      pending = save(user.id, convId, Q_QUOTE, c, 'handbook');
      expect(await stillPending(pending)).toBe(true);
      expect(await conversationRowFree(user.id, convId)).toBe(true);
    } finally {
      hold.release();
    }
    expect(await ingest).toBe('ready');
    const saved = await pending;

    // It cited the superseded version: redacted. Its quote is still in the new version: kept.
    expect(saved?.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_replaced',
      citations: [],
    });
    expect(saved?.question).toMatchObject({ content: Q_QUOTE, redactionReason: null });
    expect((await conversationState(user.id, convId)).citations).toBe(0);
  });
});

describe('reconcile cleanup against a save', () => {
  /** A user whose v1 still holds chunks although v2 is current, and a conversation. */
  async function leftover() {
    const userId = await createUser(pool);
    const v1 = await seedDocument(pool, userId, {
      title: 'Manual',
      chunks: [{ blocks: ['Old secret text.'], vector: fakeVector('old') }],
    });
    await seedDocument(pool, userId, {
      documentId: v1.documentId,
      versionNo: 2,
      current: true,
      chunks: [{ blocks: ['New text.'], vector: fakeVector('new') }],
    });
    const convId = await withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO conversations (user_id, title) VALUES ($1, 'Secrets') RETURNING id`,
        [userId],
      );
      return (rows[0] as { id: string }).id;
    });
    const key = await withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ k: string }>(
        'SELECT storage_key AS k FROM document_versions WHERE id = $1',
        [v1.versionId],
      );
      return (rows[0] as { k: string }).k;
    });
    const c: Cited = {
      documentId: v1.documentId,
      versionId: v1.versionId,
      chunkId: v1.chunkIds[0] as string,
      pageStart: 1,
      text: 'Old secret text.',
    };
    return { userId, v1, convId, key, c };
  }

  const reconcile = () =>
    runReconcile({
      pool,
      jobs: lc.jobs,
      logger: createLogger('silent'),
      staleAfterMs: 365 * 24 * HOUR,
      giveUpAfterMs: 2 * 365 * 24 * HOUR,
      batchSize: 100_000,
    });

  async function leftoverChunks(userId: string, versionId: string): Promise<number> {
    return withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM chunks WHERE version_id = $1',
        [versionId],
      );
      return rows[0]?.n ?? -1;
    });
  }

  it('raced repeatedly: never a deadlock or a foreign-key failure; the answer is saved redacted', async () => {
    for (let round = 0; round < 4; round++) {
      const { userId, v1, convId, c } = await leftover();
      const [saved] = await Promise.all([
        save(userId, convId, 'What is the secret?', c, 'Manual'),
        reconcile(),
      ]);
      expect(saved?.answer).toMatchObject({ outcome: 'redacted', citations: [] });
      expect(saved?.question).toMatchObject({ content: 'What is the secret?' });
      expect(await leftoverChunks(userId, v1.versionId)).toBe(0);
      expect((await conversationState(userId, convId)).citations).toBe(0);
    }
  });

  it('a save arriving while the cleanup holds the lock waits without locking its conversation', async () => {
    const { userId, v1, convId, key, c } = await leftover();
    const hold = holdDeleteFile((k) => k === key);
    const run = reconcile();
    await hold.inside;
    let pending: Promise<SavedExchange | null> | undefined;
    try {
      pending = save(userId, convId, 'What is the secret?', c, 'Manual');
      expect(await stillPending(pending)).toBe(true);
      expect(await conversationRowFree(userId, convId)).toBe(true);
    } finally {
      hold.release();
    }
    expect((await run).unsearchableCleaned).toBeGreaterThanOrEqual(1);
    const saved = await pending;
    expect(saved?.answer).toMatchObject({
      outcome: 'redacted',
      redactionReason: 'source_replaced',
      citations: [],
    });
    expect(await leftoverChunks(userId, v1.versionId)).toBe(0);
  });
});
