// M6: reconciliation (PLAN.md §7): stuck versions are re-sent or failed; chunks of versions that
// are no longer current are removed (with citing answers redacted). Real database, app_runtime.
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { createLogger } from '../../src/logger.js';
import { JobSender } from '../../src/modules/jobs/boss.js';
import { QUEUE, RECONCILE_CRON } from '../../src/modules/jobs/queues.js';
import { runReconcile, type ReconcileDeps } from '../../src/modules/jobs/reconcile.js';
import { registerWorkers } from '../../src/modules/jobs/worker.js';
import { seedDocument } from '../helpers/chat.js';
import { createUser, runtimePool } from '../helpers/db.js';
import { jobsWhere, removeStorage, startBoss, tempStorage } from '../helpers/documents.js';
import { FakeEmbedder, fakeVector } from '../helpers/ingestion.js';

const HOUR = 3600_000;
let pool: pg.Pool;
let boss: PgBoss;
let jobs: JobSender;

beforeAll(async () => {
  pool = runtimePool(6);
  ({ boss } = await startBoss('api'));
  jobs = new JobSender(boss);
});
afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
});

function reconcile(over: Partial<ReconcileDeps> = {}) {
  return runReconcile({
    pool,
    jobs,
    logger: createLogger('silent'),
    staleAfterMs: 0,
    giveUpAfterMs: HOUR,
    // The test database holds other files' data too: handle all of it in one run.
    batchSize: 100_000,
    ...over,
  });
}

async function version(userId: string, versionId: string) {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<{
      status: string;
      error_code: string | null;
      storage_key: string | null;
      updated_at: Date;
      chunks: number;
    }>(
      `SELECT status, error_code, storage_key, updated_at,
              (SELECT count(*) FROM chunks WHERE version_id = v.id)::int AS chunks
         FROM document_versions v WHERE id = $1`,
      [versionId],
    );
    return rows[0];
  });
}

/** A user with a ready document and a second, pending version of it. */
async function withPending(status: 'queued' | 'processing' | 'ready' | 'failed' = 'queued') {
  const userId = await createUser(pool);
  const doc = await seedDocument(pool, userId, {
    title: 'Manual',
    chunks: [{ blocks: ['Current text.'], vector: fakeVector('c') }],
  });
  const pending = await seedDocument(pool, userId, {
    documentId: doc.documentId,
    versionNo: 2,
    current: false,
    status,
    chunks: [],
  });
  return { userId, doc, pending };
}

describe('stuck versions', () => {
  it('a stale queued or processing version is re-sent to ingest once, under its owner', async () => {
    for (const status of ['queued', 'processing'] as const) {
      const { userId, pending } = await withPending(status);
      const before = await version(userId, pending.versionId);
      const result = await reconcile();
      expect(result.requeued).toBeGreaterThanOrEqual(1);

      const sent = await jobsWhere(pool, 'versionId', pending.versionId);
      expect(sent.map((j) => [j.name, j.data, j.singleton_key])).toEqual([
        [QUEUE.ingest, { userId, versionId: pending.versionId }, pending.versionId],
      ]);
      const after = await version(userId, pending.versionId);
      expect(after?.status).toBe(status);
      expect(after?.updated_at.getTime()).toBeGreaterThan(before?.updated_at.getTime() ?? 0);

      // Touched: the next run (with a realistic threshold) leaves it alone.
      await reconcile({ staleAfterMs: 20 * 60_000 });
      expect(await jobsWhere(pool, 'versionId', pending.versionId)).toHaveLength(1);
    }
  });

  it('a version that is not stale yet is left alone', async () => {
    const { pending } = await withPending('queued');
    await reconcile({ staleAfterMs: HOUR });
    expect(await jobsWhere(pool, 'versionId', pending.versionId)).toEqual([]);
  });

  it('ready and failed versions are never re-sent', async () => {
    const a = await withPending('ready');
    const b = await withPending('failed');
    await reconcile();
    expect(await jobsWhere(pool, 'versionId', a.pending.versionId)).toEqual([]);
    expect(await jobsWhere(pool, 'versionId', b.pending.versionId)).toEqual([]);
  });

  it('past the give-up limit it is failed (processing_failed), its file queued for deletion', async () => {
    const { userId, doc, pending } = await withPending('processing');
    const key = (await version(userId, pending.versionId))?.storage_key as string;
    const result = await reconcile({ giveUpAfterMs: 0 });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await version(userId, pending.versionId)).toMatchObject({
      status: 'failed',
      error_code: 'processing_failed',
      storage_key: null,
    });
    expect((await jobsWhere(pool, 'storageKey', key)).map((j) => j.name)).toEqual([
      QUEUE.deleteFile,
    ]);
    expect(await jobsWhere(pool, 'versionId', pending.versionId)).toEqual([]);
    // The current version is untouched.
    expect(await version(userId, doc.versionId)).toMatchObject({ status: 'ready', chunks: 1 });
  });
});

describe('unsearchable leftovers', () => {
  /** v1 left with chunks (and an answer citing them) after v2 became current. */
  async function leftover(userId: string) {
    const v1 = await seedDocument(pool, userId, {
      title: 'Manual',
      chunks: [{ blocks: ['Old secret text.'], vector: fakeVector('old') }],
    });
    const v2 = await seedDocument(pool, userId, {
      documentId: v1.documentId,
      versionNo: 2,
      current: true,
      chunks: [{ blocks: ['New text.'], vector: fakeVector('new') }],
    });
    const messageId = await withUser(pool, userId, async ({ client }) => {
      const conv = await client.query<{ id: string }>(
        `INSERT INTO conversations (user_id, title) VALUES ($1, 'Old question') RETURNING id`,
        [userId],
      );
      const convId = conv.rows[0]?.id;
      await client.query(
        `INSERT INTO messages (conversation_id, user_id, role, content)
         VALUES ($1, $2, 'user', 'What is the secret?')`,
        [convId, userId],
      );
      const msg = await client.query<{ id: string }>(
        `INSERT INTO messages (conversation_id, user_id, role, content, outcome)
         VALUES ($1, $2, 'assistant', 'Old secret text. [1]', 'answered') RETURNING id`,
        [convId, userId],
      );
      const id = msg.rows[0]?.id as string;
      await client.query(
        `INSERT INTO citations (message_id, user_id, ordinal, document_id, version_id, chunk_id,
                                block_start, block_end, page_start, page_end, quoted_text,
                                doc_title, version_no)
         VALUES ($1, $2, 1, $3, $4, $5, 0, 0, 1, 1, 'Old secret text.', 'Manual', 1)`,
        [id, userId, v1.documentId, v1.versionId, v1.chunkIds[0]],
      );
      return id;
    });
    return { v1, v2, messageId };
  }

  it('maint_unsearchable_chunk_versions lists exactly the non-current versions holding chunks, ids only', async () => {
    const a = await createUser(pool);
    const b = await createUser(pool);
    const la = await leftover(a);
    const lb = await leftover(b);
    const res = await pool.query('SELECT * FROM public.maint_unsearchable_chunk_versions(100000)');
    expect(res.fields.map((f) => f.name)).toEqual(['user_id', 'version_id']);
    const pairs = res.rows as { user_id: string; version_id: string }[];
    expect(pairs).toContainEqual({ user_id: a, version_id: la.v1.versionId });
    expect(pairs).toContainEqual({ user_id: b, version_id: lb.v1.versionId });
    const ids = pairs.map((p) => p.version_id);
    expect(ids).not.toContain(la.v2.versionId);
    expect(ids).not.toContain(lb.v2.versionId);
    const limited = await pool.query('SELECT * FROM public.maint_unsearchable_chunk_versions(1)');
    expect(limited.rowCount).toBe(1);
  });

  it('removes them, redacts answers citing them, releases the file; current versions untouched', async () => {
    const userId = await createUser(pool);
    const other = await createUser(pool);
    const { v1, v2, messageId } = await leftover(userId);
    const otherDoc = await seedDocument(pool, other, {
      chunks: [{ blocks: ['Unrelated.'], vector: fakeVector('u') }],
    });
    const key = (await version(userId, v1.versionId))?.storage_key as string;

    const result = await reconcile({ staleAfterMs: 365 * 24 * HOUR });
    expect(result.unsearchableCleaned).toBeGreaterThanOrEqual(1);

    expect(await version(userId, v1.versionId)).toMatchObject({
      status: 'superseded',
      storage_key: null,
      chunks: 0,
    });
    expect(await version(userId, v2.versionId)).toMatchObject({ status: 'ready', chunks: 1 });
    expect(await version(other, otherDoc.versionId)).toMatchObject({ status: 'ready', chunks: 1 });
    expect((await jobsWhere(pool, 'storageKey', key)).map((j) => j.name)).toEqual([
      QUEUE.deleteFile,
    ]);
    const msg = await withUser(pool, userId, async ({ client }) => {
      const m = await client.query<{ content: string; outcome: string; redaction_reason: string }>(
        'SELECT content, outcome, redaction_reason FROM messages WHERE id = $1',
        [messageId],
      );
      const c = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM citations WHERE message_id = $1',
        [messageId],
      );
      return { ...m.rows[0], citations: c.rows[0]?.n };
    });
    expect(msg).toEqual({
      content:
        "This answer cited an earlier version of 'Manual' that has since been replaced. Ask again to get an answer from the current version.",
      outcome: 'redacted',
      redaction_reason: 'source_replaced',
      citations: 0,
    });
    const listed = await pool.query<{ version_id: string }>(
      'SELECT version_id FROM public.maint_unsearchable_chunk_versions(100000)',
    );
    expect(listed.rows.map((r) => r.version_id)).not.toContain(v1.versionId);
  });

  it('a clean database needs nothing: a second run changes nothing', async () => {
    await reconcile({ staleAfterMs: 365 * 24 * HOUR });
    const again = await reconcile({ staleAfterMs: 365 * 24 * HOUR });
    expect(again).toEqual({ requeued: 0, failed: 0, unsearchableCleaned: 0, redacted: 0 });
  });
});

describe('through pg-boss', () => {
  it('the worker schedules reconcile every 10 minutes and runs a reconcile job', async () => {
    const storage = await tempStorage();
    const { boss: worker, errors } = await startBoss('worker');
    try {
      await registerWorkers({
        boss: worker,
        pool,
        storage,
        logger: createLogger('silent'),
        orphanGraceMs: HOUR,
        embedder: new FakeEmbedder(),
        ingestLimits: {
          maxPages: 500,
          maxFileBytes: 1 << 20,
          extractTimeoutMs: 30_000,
          extractMaxHeapMb: 256,
        },
        reconcile: { staleAfterMs: 0, giveUpAfterMs: HOUR },
      });
      const schedules = await worker.getSchedules();
      expect(schedules.find((s) => s.name === QUEUE.reconcile)?.cron).toBe(RECONCILE_CRON);

      const { userId, pending } = await withPending('queued');
      await worker.send(QUEUE.reconcile, {});
      await worker.drain(QUEUE.reconcile, { timeoutSeconds: 30 });
      const sent = await jobsWhere(pool, 'versionId', pending.versionId);
      expect(sent.map((j) => j.data)).toEqual([{ userId, versionId: pending.versionId }]);
      expect(errors).toEqual([]);
    } finally {
      await worker.stop({ graceful: false });
      await removeStorage(storage);
    }
  });
});
