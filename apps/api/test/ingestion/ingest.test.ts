// M3: the ingest job end to end against PostgreSQL: claim → extract → chunk → embed → activate,
// terminal and transient failures, retries, duplicates, cancellation, replacement and isolation.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { createLogger } from '../../src/logger.js';
import {
  cancelPendingVersions,
  insertDocument,
  insertVersion,
  lockDocument,
} from '../../src/modules/documents/repository.js';
import {
  handleIngest,
  handleIngestDead,
  resumeDelaySeconds,
  type IngestDeps,
} from '../../src/modules/ingestion/ingest.js';
import { claimVersion } from '../../src/modules/ingestion/repository.js';
import { runReconcile } from '../../src/modules/jobs/reconcile.js';
import { EmbeddingError, type EmbeddingProvider } from '../../src/providers/embedding/types.js';
import { JobSender } from '../../src/modules/jobs/boss.js';
import { QUEUE } from '../../src/modules/jobs/queues.js';
import { newStorageKey } from '../../src/storage/keys.js';
import type { LocalDiskStorage } from '../../src/storage/LocalDiskStorage.js';
import { createUser, runtimePool } from '../helpers/db.js';
import { jobsWhere, removeStorage, startBoss, tempStorage } from '../helpers/documents.js';
import {
  FakeEmbedder,
  PARAGRAPH,
  buildEncryptedPdf,
  buildPdf,
  lines,
  readFixture,
} from '../helpers/ingestion.js';

const pool = runtimePool(6);
let boss: PgBoss;
let jobs: JobSender;
let storage: LocalDiskStorage;
let embedder: FakeEmbedder;

const LIMITS = {
  maxPages: 500,
  maxFileBytes: 50 * 1024 * 1024,
  extractTimeoutMs: 60_000,
  extractMaxHeapMb: 512,
};

function deps(overrides: Partial<IngestDeps> = {}): IngestDeps {
  return {
    pool,
    storage,
    jobs,
    embedder,
    logger: createLogger('silent'),
    limits: LIMITS,
    ...overrides,
  };
}

beforeAll(async () => {
  ({ boss } = await startBoss('api'));
  jobs = new JobSender(boss);
  storage = await tempStorage();
});
afterAll(async () => {
  await boss.stop({ graceful: false });
  await removeStorage(storage);
  await pool.end();
});
beforeEach(() => {
  embedder = new FakeEmbedder();
});

interface Seeded {
  userId: string;
  documentId: string;
  versionId: string;
  storageKey: string;
}

/** What an upload leaves behind: a stored file and a queued version (cancelling older pending ones). */
async function upload(
  userId: string,
  pdf: Buffer,
  opts: { documentId?: string; title?: string; writeFile?: boolean } = {},
): Promise<Seeded> {
  const storageKey = newStorageKey();
  if (opts.writeFile ?? true) {
    const staged = storage.newStagingFile();
    await writeFile(staged.path, pdf);
    await storage.promote(staged.path, storageKey);
  }
  return withUser(pool, userId, async (tx) => {
    let documentId = opts.documentId;
    if (documentId) {
      await lockDocument(tx, documentId);
      for (const key of await cancelPendingVersions(tx, documentId)) {
        await jobs.sendDeleteFile(tx, { storageKey: key });
      }
    } else {
      documentId = await insertDocument(tx, opts.title ?? 'Test document');
    }
    const versionId = await insertVersion(tx, {
      documentId,
      storageKey,
      filename: 'test.pdf',
      sizeBytes: pdf.length,
    });
    return { userId, documentId, versionId, storageKey };
  });
}

interface VersionState {
  status: string;
  error_code: string | null;
  storage_key: string | null;
  page_count: number | null;
  skipped_pages: number[];
}

async function versionState(s: { userId: string; versionId: string }): Promise<VersionState> {
  return withUser(pool, s.userId, async ({ client }) => {
    const { rows } = await client.query<VersionState>(
      'SELECT status, error_code, storage_key, page_count, skipped_pages FROM document_versions WHERE id = $1',
      [s.versionId],
    );
    if (!rows[0]) throw new Error('version not found');
    return rows[0];
  });
}

async function currentVersion(s: { userId: string; documentId: string }): Promise<string | null> {
  return withUser(pool, s.userId, async ({ client }) => {
    const { rows } = await client.query<{ current_version_id: string | null }>(
      'SELECT current_version_id FROM documents WHERE id = $1',
      [s.documentId],
    );
    return rows[0]?.current_version_id ?? null;
  });
}

async function chunkStats(s: { userId: string; versionId: string }) {
  return withUser(pool, s.userId, async ({ client }) => {
    const { rows } = await client.query<{
      chunks: string;
      distinct_ordinals: string;
      blocks: string;
    }>(
      `SELECT count(*) AS chunks, count(DISTINCT ordinal) AS distinct_ordinals,
              (SELECT count(*) FROM chunk_blocks b JOIN chunks c2 ON c2.id = b.chunk_id
                WHERE c2.version_id = $1) AS blocks
         FROM chunks WHERE version_id = $1`,
      [s.versionId],
    );
    const r = rows[0];
    return {
      chunks: Number(r?.chunks),
      distinctOrdinals: Number(r?.distinct_ordinals),
      blocks: Number(r?.blocks),
    };
  });
}

const run = (s: Seeded, d: IngestDeps = deps(), signal?: AbortSignal) =>
  handleIngest(d, { data: { userId: s.userId, versionId: s.versionId }, signal });

async function deleteFileJobs(key: string) {
  return (await jobsWhere(pool, 'storageKey', key)).filter((j) => j.name === QUEUE.deleteFile);
}

describe('successful ingestion', () => {
  it('activates the version: chunks with embeddings and blocks, ready, current', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'), {
      title: 'Operations Handbook',
    });
    expect(await run(s)).toBe('ready');

    expect(await versionState(s)).toMatchObject({
      status: 'ready',
      error_code: null,
      page_count: 3,
      skipped_pages: [],
    });
    expect(await currentVersion(s)).toBe(s.versionId);
    // The original stays: a ready version keeps its file.
    expect((await versionState(s)).storage_key).toBe(s.storageKey);
    expect(await storage.exists(s.storageKey)).toBe(true);

    const stats = await chunkStats(s);
    expect(stats.chunks).toBeGreaterThan(5);
    expect(stats.distinctOrdinals).toBe(stats.chunks);
    expect(stats.blocks).toBeGreaterThan(stats.chunks);
    expect(embedder.calls.flat()).toHaveLength(stats.chunks);

    const row = await withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{
        embedding_model: string;
        dims: number;
        section_path: string[];
        page_start: number;
        embed_text: string;
        tsv_ok: boolean;
        block_pages: number[];
      }>(
        `SELECT c.embedding_model, vector_dims(c.embedding) AS dims, c.section_path, c.page_start,
                c.embed_text, c.tsv @@ to_tsquery('english', 'restocking') AS tsv_ok,
                ARRAY(SELECT page FROM chunk_blocks b WHERE b.chunk_id = c.id ORDER BY block_index) AS block_pages
           FROM chunks c
          WHERE c.version_id = $1 AND c.content LIKE '%restocking fee of 15 percent%'`,
        [s.versionId],
      );
      return rows[0];
    });
    expect(row).toMatchObject({
      embedding_model: 'fake-embed-1',
      dims: 1024,
      section_path: ['Operations Handbook', '3. Sales and Returns', '3.2 Restocking fee'],
      page_start: 2,
      tsv_ok: true,
    });
    expect(row?.embed_text.startsWith('Document: Operations Handbook | Section: ')).toBe(true);
    expect(row?.block_pages.every((p) => p === 2)).toBe(true);
  });

  it('table rows are stored one per block with the header as block 0', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('table-heavy.pdf'));
    expect(await run(s)).toBe('ready');
    const blocks = await withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ block_index: number; text: string; page: number }>(
        `SELECT b.block_index, b.text, b.page FROM chunk_blocks b JOIN chunks c ON c.id = b.chunk_id
          WHERE c.version_id = $1 AND c.kind = 'table'
            AND EXISTS (SELECT 1 FROM chunk_blocks x WHERE x.chunk_id = c.id AND x.text LIKE 'PMP-7024 |%')
          ORDER BY b.block_index`,
        [s.versionId],
      );
      return rows;
    });
    expect(blocks[0]).toEqual({
      block_index: 0,
      text: 'SKU | Description | Category | Unit price | In stock',
      page: 1,
    });
    expect(blocks.map((b) => b.text)).toContain(
      'PMP-7024 | Series 7 bilge pump 24V | Pumps | 214.50 | 17',
    );
  });

  it('a mixed PDF is processed and records its skipped pages', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('mixed.pdf'));
    expect(await run(s)).toBe('ready');
    expect(await versionState(s)).toMatchObject({
      status: 'ready',
      page_count: 4,
      skipped_pages: [2, 4],
    });
  });

  it('nothing is visible for the version until activation commits', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    let midway: { state: VersionState; current: string | null; chunks: number } | null = null;
    embedder.beforeReturn = async () => {
      midway = {
        state: await versionState(s),
        current: await currentVersion(s),
        chunks: (await chunkStats(s)).chunks,
      };
    };
    expect(await run(s)).toBe('ready');
    expect(midway).toMatchObject({ state: { status: 'processing' }, current: null, chunks: 0 });
  });
});

describe('terminal failures: failed with a code, file released, nothing stuck in processing', () => {
  async function expectFailed(s: Seeded, code: string, pageCount: number | null = null) {
    const state = await versionState(s);
    expect(state).toMatchObject({ status: 'failed', error_code: code, storage_key: null });
    if (pageCount !== null) expect(state.page_count).toBe(pageCount);
    expect(await currentVersion(s)).toBeNull();
    expect((await chunkStats(s)).chunks).toBe(0);
  }

  it('entirely scanned: no_text_layer, delete-file queued in the same transaction', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('scanned.pdf'));
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'no_text_layer', 3);
    expect(await deleteFileJobs(s.storageKey)).toHaveLength(1);
    expect(embedder.calls).toEqual([]); // nothing was sent to the provider
  });

  it('original missing: file_missing', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'), { writeFile: false });
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'file_missing');
    expect(await deleteFileJobs(s.storageKey)).toHaveLength(1);
  });

  it('original deleted after upload: file_missing', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    await storage.delete(s.storageKey);
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'file_missing');
  });

  it('original damaged (size differs from the upload): file_unreadable', async () => {
    const userId = await createUser(pool);
    const pdf = await readFixture('text-heavy.pdf');
    const s = await upload(userId, pdf);
    await writeFile(storage.pathFor(s.storageKey), pdf.subarray(0, 1000));
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'file_unreadable');
  });

  it('original replaced by a directory: file_unreadable', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'), { writeFile: false });
    await mkdir(storage.pathFor(s.storageKey), { recursive: true });
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'file_unreadable');
  });

  it('original larger than the file limit is not read: file_unreadable', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    expect(await run(s, deps({ limits: { ...LIMITS, maxFileBytes: 1000 } }))).toBe('failed');
    await expectFailed(s, 'file_unreadable');
  });

  it('encrypted: pdf_encrypted', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await buildEncryptedPdf());
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'pdf_encrypted');
  });

  it('not a PDF beyond its header: pdf_unreadable', async () => {
    const userId = await createUser(pool);
    const s = await upload(
      userId,
      Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2000, 0x20)]),
    );
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'pdf_unreadable');
  });

  it('over the page limit: too_many_pages with the page count', async () => {
    const userId = await createUser(pool);
    const s = await upload(
      userId,
      await buildPdf(Array.from({ length: 4 }, () => ({ texts: lines([PARAGRAPH]) }))),
    );
    expect(await run(s, deps({ limits: { ...LIMITS, maxPages: 3 } }))).toBe('failed');
    await expectFailed(s, 'too_many_pages', 4);
  });

  it('no text at all: no_text', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await buildPdf([{}, {}]));
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'no_text', 2);
  });

  it('the provider rejects the content: embedding_rejected', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.reject = true;
    expect(await run(s)).toBe('failed');
    await expectFailed(s, 'embedding_rejected', 3);
  });

  it('ingest-dead (retries exhausted): processing_failed with delete-file', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    await withUser(pool, userId, ({ client }) =>
      client.query(`UPDATE document_versions SET status = 'processing' WHERE id = $1`, [
        s.versionId,
      ]),
    );
    await handleIngestDead(deps(), { userId, versionId: s.versionId });
    await expectFailed(s, 'processing_failed');
    expect(await deleteFileJobs(s.storageKey)).toHaveLength(1);
  });

  it('ingest-dead leaves a cancelled or ready version alone', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    expect(await run(s)).toBe('ready');
    await handleIngestDead(deps(), { userId, versionId: s.versionId });
    expect(await versionState(s)).toMatchObject({ status: 'ready', storage_key: s.storageKey });
    expect(await deleteFileJobs(s.storageKey)).toEqual([]);
  });
});

describe('transient failures, retries and duplicates', () => {
  it('a transient embedding failure throws (pg-boss retries); the retry activates exactly one copy', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.transientFailures = 1;
    await expect(run(s)).rejects.toMatchObject({ name: 'EmbeddingError', transient: true });
    expect(await versionState(s)).toMatchObject({
      status: 'processing',
      storage_key: s.storageKey,
    });
    expect((await chunkStats(s)).chunks).toBe(0);
    expect(await currentVersion(s)).toBeNull();

    expect(await run(s)).toBe('ready');
    const stats = await chunkStats(s);
    expect(stats.distinctOrdinals).toBe(stats.chunks);
  });

  it('a job for an already-ready version does nothing and adds no chunks', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    expect(await run(s)).toBe('ready');
    const before = await chunkStats(s);
    expect(await run(s)).toBe('skipped');
    expect(await chunkStats(s)).toEqual(before);
  });

  it('two concurrent jobs for one version: one activates, the other does not; no duplicates', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('table-heavy.pdf'));
    const outcomes = await Promise.all([run(s), run(s)]);
    expect(outcomes.sort()).toEqual(['not_activated', 'ready']);
    const stats = await chunkStats(s);
    expect(stats.chunks).toBeGreaterThan(0);
    expect(stats.distinctOrdinals).toBe(stats.chunks);
  });

  it('an aborted job (claim lost) is not activated and is retried later', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    const controller = new AbortController();
    embedder.beforeReturn = () => {
      controller.abort(new Error('claim lost'));
      return Promise.resolve();
    };
    await expect(run(s, deps(), controller.signal)).rejects.toThrow('claim lost');
    expect(await versionState(s)).toMatchObject({ status: 'processing' });
    expect((await chunkStats(s)).chunks).toBe(0);
  });

  it('a malformed payload is dropped', async () => {
    expect(await handleIngest(deps(), { data: { versionId: 'x' } })).toBe('dropped');
  });
});

describe('cancellation and deletion during processing', () => {
  it('a newer upload cancels the version mid-processing: no activation, no chunks', async () => {
    const userId = await createUser(pool);
    const v1 = await upload(userId, await readFixture('text-heavy.pdf'));
    let v2: Seeded | null = null;
    embedder.beforeReturn = async () => {
      embedder.beforeReturn = null;
      v2 = await upload(userId, await readFixture('table-heavy.pdf'), {
        documentId: v1.documentId,
      });
    };
    expect(await run(v1)).toBe('not_activated');
    expect(await versionState(v1)).toMatchObject({ status: 'cancelled', storage_key: null });
    expect((await chunkStats(v1)).chunks).toBe(0);
    expect(await currentVersion(v1)).toBeNull();
    // The newer version then processes normally.
    expect(await run(v2 as unknown as Seeded)).toBe('ready');
    expect(await currentVersion(v1)).toBe((v2 as unknown as Seeded).versionId);
  });

  it('a cancelled version is skipped when its job runs', async () => {
    const userId = await createUser(pool);
    const v1 = await upload(userId, await readFixture('text-heavy.pdf'));
    await upload(userId, await readFixture('text-heavy.pdf'), { documentId: v1.documentId });
    expect(await run(v1)).toBe('skipped');
  });

  it('the document is deleted mid-processing: nothing activated, no error', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.beforeReturn = () =>
      withUser(pool, userId, ({ client }) =>
        client.query('DELETE FROM documents WHERE id = $1', [s.documentId]),
      ).then(() => undefined);
    expect(await run(s)).toBe('not_activated');
  });

  it('a terminal failure after cancellation does not resurrect or re-fail the version', async () => {
    const userId = await createUser(pool);
    const v1 = await upload(userId, await readFixture('scanned.pdf'));
    // Cancel before the job runs its failure transaction: claim first, then cancel.
    const d = deps({
      extract: async (data, opts) => {
        await upload(userId, await readFixture('text-heavy.pdf'), { documentId: v1.documentId });
        const { extractPdf } = await import('../../src/modules/ingestion/pdf/extract.js');
        return extractPdf(data, opts);
      },
    });
    expect(await run(v1, d)).toBe('not_activated');
    expect(await versionState(v1)).toMatchObject({ status: 'cancelled', error_code: null });
  });
});

describe('replacement: activation switches the searchable version atomically (§11)', () => {
  it('supersedes the old version, deletes its chunks, queues its file and redacts citing answers', async () => {
    const userId = await createUser(pool);
    const v1 = await upload(userId, await readFixture('text-heavy.pdf'), { title: 'Handbook' });
    expect(await run(v1)).toBe('ready');

    // An answer citing v1, plus the user's question.
    const ids = await withUser(pool, userId, async ({ client }) => {
      const conv = await client.query<{ id: string }>(
        `INSERT INTO conversations (user_id, title) VALUES ($1, 'q') RETURNING id`,
        [userId],
      );
      const conversationId = conv.rows[0]?.id;
      const q = await client.query<{ id: string }>(
        `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'What is the restocking fee?') RETURNING id`,
        [conversationId, userId],
      );
      const a = await client.query<{ id: string }>(
        `INSERT INTO messages (conversation_id, user_id, role, content, outcome, missing_info, retrieval_meta)
         VALUES ($1, $2, 'assistant', 'The fee is 15 percent [1].', 'answered', '{x}', '{"k":1}') RETURNING id`,
        [conversationId, userId],
      );
      const chunk = await client.query<{ id: string }>(
        'SELECT id FROM chunks WHERE version_id = $1 ORDER BY ordinal LIMIT 1',
        [v1.versionId],
      );
      await client.query(
        `INSERT INTO citations (message_id, user_id, document_id, version_id, chunk_id, block_start, block_end,
                                page_start, page_end, quoted_text, doc_title, version_no, ordinal)
         VALUES ($1, $2, $3, $4, $5, 0, 0, 1, 1, 'quote', 'Handbook', 1, 1)`,
        [a.rows[0]?.id, userId, v1.documentId, v1.versionId, chunk.rows[0]?.id],
      );
      return { question: q.rows[0]?.id, answer: a.rows[0]?.id };
    });

    const v2 = await upload(userId, await readFixture('table-heavy.pdf'), {
      documentId: v1.documentId,
    });
    // Until v2 is activated, v1 stays current and searchable.
    expect(await currentVersion(v1)).toBe(v1.versionId);
    expect(await run(v2)).toBe('ready');

    expect(await currentVersion(v1)).toBe(v2.versionId);
    expect(await versionState(v1)).toMatchObject({ status: 'superseded', storage_key: null });
    expect((await chunkStats(v1)).chunks).toBe(0);
    expect((await chunkStats(v2)).chunks).toBeGreaterThan(0);
    expect(await deleteFileJobs(v1.storageKey)).toHaveLength(1);

    const msgs = await withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{
        id: string;
        content: string;
        outcome: string | null;
        redaction_reason: string | null;
        missing_info: string[];
        retrieval_meta: unknown;
        citations: string;
      }>(
        `SELECT m.id, m.content, m.outcome, m.redaction_reason, m.missing_info, m.retrieval_meta,
                (SELECT count(*) FROM citations c WHERE c.message_id = m.id) AS citations
           FROM messages m WHERE m.id = ANY ($1::uuid[])`,
        [[ids.question, ids.answer]],
      );
      return new Map(rows.map((r) => [r.id, r]));
    });
    expect(msgs.get(ids.question as string)).toMatchObject({
      content: 'What is the restocking fee?',
      outcome: null,
    });
    expect(msgs.get(ids.answer as string)).toMatchObject({
      content:
        "This answer cited an earlier version of 'Handbook' that has since been replaced. Ask again to get an answer from the current version.",
      outcome: 'redacted',
      redaction_reason: 'source_replaced',
      missing_info: [],
      retrieval_meta: null,
      citations: '0',
    });
  });

  it('only the current version has chunks: searchable = current_version_id', async () => {
    const userId = await createUser(pool);
    const v1 = await upload(userId, await readFixture('text-heavy.pdf'));
    await run(v1);
    const v2 = await upload(userId, await readFixture('mixed.pdf'), { documentId: v1.documentId });
    await run(v2);
    const versions = await withUser(pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ version_id: string; current: boolean }>(
        `SELECT DISTINCT c.version_id, c.version_id = d.current_version_id AS current
           FROM chunks c JOIN documents d ON d.id = c.document_id`,
      );
      return rows;
    });
    expect(versions).toEqual([{ version_id: v2.versionId, current: true }]);
  });

  it('a failed replacement leaves the current version, its chunks and answers untouched', async () => {
    const userId = await createUser(pool);
    const v1 = await upload(userId, await readFixture('text-heavy.pdf'));
    await run(v1);
    const before = await chunkStats(v1);
    const v2 = await upload(userId, await readFixture('scanned.pdf'), {
      documentId: v1.documentId,
    });
    expect(await run(v2)).toBe('failed');
    expect(await currentVersion(v1)).toBe(v1.versionId);
    expect(await versionState(v1)).toMatchObject({ status: 'ready', storage_key: v1.storageKey });
    expect(await chunkStats(v1)).toEqual(before);
    expect(await versionState(v2)).toMatchObject({ status: 'failed', error_code: 'no_text_layer' });
  });
});

describe('isolation', () => {
  it("a job naming another user's version does nothing (RLS hides it)", async () => {
    const alice = await createUser(pool);
    const bob = await createUser(pool);
    const s = await upload(alice, await readFixture('text-heavy.pdf'));
    expect(await handleIngest(deps(), { data: { userId: bob, versionId: s.versionId } })).toBe(
      'skipped',
    );
    expect(await versionState(s)).toMatchObject({ status: 'queued' });
    expect(embedder.calls).toEqual([]);

    // ingest-dead with the wrong user cannot fail Alice's version either.
    await handleIngestDead(deps(), { userId: bob, versionId: s.versionId });
    expect(await versionState(s)).toMatchObject({ status: 'queued', storage_key: s.storageKey });
  });

  it('chunks and blocks belong to the owner and are invisible to other users', async () => {
    const alice = await createUser(pool);
    const bob = await createUser(pool);
    const s = await upload(alice, await readFixture('text-heavy.pdf'));
    await run(s);
    const counts = (userId: string) =>
      withUser(pool, userId, async ({ client }) => {
        const { rows } = await client.query<{ c: string; b: string; foreign: string }>(
          `SELECT (SELECT count(*) FROM chunks WHERE version_id = $1) AS c,
                  (SELECT count(*) FROM chunk_blocks b JOIN chunks x ON x.id = b.chunk_id WHERE x.version_id = $1) AS b,
                  (SELECT count(*) FROM chunks WHERE version_id = $1 AND user_id <> $2) AS foreign`,
          [s.versionId, userId],
        );
        return rows[0];
      });
    const mine = await counts(alice);
    expect(Number(mine?.c)).toBeGreaterThan(0);
    expect(Number(mine?.b)).toBeGreaterThan(0);
    expect(mine?.foreign).toBe('0');
    expect(await counts(bob)).toEqual({ c: '0', b: '0', foreign: '0' });
  });
});

describe('logging', () => {
  it('logs ids and counts only, never document text', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ level: 'trace' }, sink);
    const userId = await createUser(pool);
    const ok = await upload(userId, await readFixture('text-heavy.pdf'), {
      title: 'Secret Title 42',
    });
    await run(ok, deps({ logger }));
    const bad = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.transientFailures = 1;
    await run(bad, deps({ logger })).catch(() => undefined);
    const out = lines.join('');
    expect(out).toContain(ok.versionId);
    expect(out).toContain('ingest: version activated');
    expect(out).toContain('transient failure');
    for (const secret of ['Secret Title 42', 'restocking fee', 'Halvorsen', 'bilge']) {
      expect(out).not.toContain(secret);
    }
  });

  it('a transient failure whose message quotes document text logs metadata only', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    // A plain pino logger: the ingest path must be safe without the app logger's serializers.
    const logger = pino({ level: 'trace' }, sink);
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.beforeReturn = () => {
      embedder.beforeReturn = null;
      const err = new Error('SENTINEL-INGEST-MESSAGE restocking fee', {
        cause: new Error('SENTINEL-INGEST-CAUSE'),
      });
      return Promise.reject(err);
    };
    await expect(run(s, deps({ logger }))).rejects.toThrow();
    const out = lines.join('');
    expect(out).toContain('transient failure');
    expect(out).toContain(s.versionId);
    expect(out).toContain('"category":"internal"');
    for (const secret of ['SENTINEL-INGEST', 'restocking fee']) {
      expect(out).not.toContain(secret);
    }
  });
});

describe('through pg-boss', () => {
  it('a committed ingest job is processed by the registered worker', async () => {
    const { registerWorkers } = await import('../../src/modules/jobs/worker.js');
    const { boss: workerBoss } = await startBoss('worker');
    try {
      await registerWorkers({
        boss: workerBoss,
        pool,
        storage,
        logger: createLogger('silent'),
        orphanGraceMs: 3600_000,
        embedder,
        ingestLimits: LIMITS,
        reconcile: { staleAfterMs: 30 * 60_000, giveUpAfterMs: 24 * 3600_000 },
      });
      const userId = await createUser(pool);
      const s = await upload(userId, await readFixture('mixed.pdf'));
      await withUser(pool, userId, (tx) => jobs.sendIngest(tx, { userId, versionId: s.versionId }));
      await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });
      expect(await versionState(s)).toMatchObject({ status: 'ready', skipped_pages: [2, 4] });

      // Retries exhausted → dead-lettered → ingest-dead marks the version failed.
      const t = await upload(userId, await readFixture('text-heavy.pdf'));
      embedder.transientFailures = 100;
      await workerBoss.send(
        QUEUE.ingest,
        { userId, versionId: t.versionId },
        { retryLimit: 0, singletonKey: randomUUID() },
      );
      await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });
      await workerBoss.drain(QUEUE.ingestDead, { timeoutSeconds: 60 });
      expect(await versionState(t)).toMatchObject({
        status: 'failed',
        error_code: 'processing_failed',
        storage_key: null,
      });
    } finally {
      await workerBoss.stop({ graceful: false });
    }
  });
});

/**
 * pg-boss stores a failed handler's error (serialize-error: name, message, stack, code, the whole
 * cause chain and every own enumerable property) in pgboss.job.output, and a dead-lettered job's
 * output again in its dead-letter copy's source_output. These tests plant markers where an
 * unexpected ingestion error would carry user data and read the stored rows back.
 */
describe('persisted job failures (pg-boss output)', () => {
  const MARK = {
    sql: 'SENTINEL-JOB-SQL-VALUE-81f2',
    message: 'SENTINEL-JOB-MESSAGE-4c0a',
    cause: 'SENTINEL-JOB-CAUSE-e7b9',
    deepCause: 'SENTINEL-JOB-DEEP-CAUSE-2d61',
    detail: 'SENTINEL-JOB-DETAIL-93aa',
    prop: 'SENTINEL-JOB-PROP-5be4',
    doc: 'restocking fee',
  };
  const ALL = Object.values(MARK);

  interface StoredJob {
    name: string;
    state: string;
    retry_count: number;
    output: unknown;
    source_output: unknown;
  }

  async function storedJobs(versionId: string): Promise<StoredJob[]> {
    const { rows } = await pool.query<StoredJob>(
      `SELECT name, state, retry_count, output, source_output
         FROM pgboss.job WHERE data ->> 'versionId' = $1 ORDER BY created_on`,
      [versionId],
    );
    return rows;
  }

  function expectNoMarkers(value: unknown): void {
    const text = JSON.stringify(value);
    for (const m of ALL) expect(text).not.toContain(m);
  }

  let workerBoss: PgBoss;
  beforeAll(async () => {
    const { registerWorkers } = await import('../../src/modules/jobs/worker.js');
    ({ boss: workerBoss } = await startBoss('worker'));
    await registerWorkers({
      boss: workerBoss,
      pool,
      storage,
      logger: createLogger('silent'),
      orphanGraceMs: 3600_000,
      // Resolved per call, so each test's beforeEach embedder is the one used.
      embedder: {
        get model() {
          return embedder.model;
        },
        dimensions: 1024,
        embedDocuments: (t, o) => embedder.embedDocuments(t, o),
        embedQuery: (t, o) => embedder.embedQuery(t, o),
      },
      ingestLimits: LIMITS,
      reconcile: { staleAfterMs: 30 * 60_000, giveUpAfterMs: 24 * 3600_000 },
    });
  });
  afterAll(() => workerBoss.stop({ graceful: false }));

  it('a real PostgreSQL error quoting a value: stored output keeps SQLSTATE, not the value; the job still retries', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.beforeReturn = async () => {
      embedder.beforeReturn = null;
      // The driver's message quotes the value: 'invalid input syntax for type uuid: "…"'.
      await pool.query('SELECT $1::uuid', [`${MARK.sql} ${MARK.doc}`]);
    };
    await workerBoss.send(
      QUEUE.ingest,
      { userId, versionId: s.versionId },
      { retryLimit: 1, retryDelay: 3600, singletonKey: randomUUID() },
    );
    await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });

    const [job] = await storedJobs(s.versionId);
    // Retry behaviour unchanged: the transient failure is scheduled for a retry.
    expect(job).toMatchObject({ name: QUEUE.ingest, state: 'retry' });
    expect(await versionState(s)).toMatchObject({ status: 'processing' });
    expectNoMarkers(job?.output);
    expect(job?.output).toMatchObject({
      name: 'JobFailure',
      code: '22P02',
      error: { type: 'DatabaseError', category: 'database', code: '22P02' },
    });
    expect((job?.output as { stack: string }).stack).toMatch(/\n\s+at /);
  });

  it('messages, nested causes and enumerable properties never reach output or the dead-letter copy', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.beforeReturn = () => {
      embedder.beforeReturn = null;
      const err = Object.assign(
        new Error(`${MARK.message} ${MARK.doc}`, {
          cause: new Error(MARK.cause, { cause: new AggregateError([], MARK.deepCause) }),
        }),
        {
          code: '23514',
          severity: 'ERROR',
          table: 'chunks',
          constraint: 'chunks_content_check',
          detail: `Failing row contains (${MARK.detail}, ${MARK.doc}).`,
          where: MARK.detail,
          parameters: [MARK.prop],
          body: MARK.prop,
        },
      );
      return Promise.reject(err);
    };
    await workerBoss.send(
      QUEUE.ingest,
      { userId, versionId: s.versionId },
      { retryLimit: 0, singletonKey: randomUUID() },
    );
    await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });
    await workerBoss.drain(QUEUE.ingestDead, { timeoutSeconds: 60 });

    const rows = await storedJobs(s.versionId);
    const failed = rows.find((r) => r.name === QUEUE.ingest);
    const dead = rows.find((r) => r.name === QUEUE.ingestDead);
    // Dead-lettering unchanged: the job failed, its copy ran, the version is failed.
    expect(failed?.state).toBe('failed');
    expect(dead?.state).toBe('completed');
    expect(await versionState(s)).toMatchObject({
      status: 'failed',
      error_code: 'processing_failed',
    });
    expectNoMarkers(rows);
    expect(failed?.output).toMatchObject({
      code: '23514',
      error: {
        category: 'database',
        db: { table: 'chunks', constraint: 'chunks_content_check' },
        cause: { type: 'Error', cause: { type: 'AggregateError' } },
      },
    });
    expect(dead?.source_output).toEqual(failed?.output);
  });
});

// ---------------------------------------------------------------------------------------------
// Stage 2: rate-limit pauses, the progress heartbeat and reconciliation. Embeddings are faked; the
// pg-boss start time is advanced in SQL, since pg-boss compares it with the database clock.
// ---------------------------------------------------------------------------------------------

interface IngestJobRow {
  id: string;
  state: string;
  retry_count: number;
  deferred: boolean;
  delay_s: number;
  expire_seconds: number;
}

async function ingestJobs(versionId: string): Promise<IngestJobRow[]> {
  const { rows } = await pool.query<IngestJobRow>(
    `SELECT id, state, retry_count, start_after > now() AS deferred,
            EXTRACT(EPOCH FROM start_after - now())::float8 AS delay_s, expire_seconds
       FROM pgboss.job WHERE name = $1 AND data ->> 'versionId' = $2 ORDER BY created_on`,
    [QUEUE.ingest, versionId],
  );
  return rows;
}

async function updatedAtMs(s: { userId: string; versionId: string }): Promise<number> {
  return withUser(pool, s.userId, async ({ client }) => {
    const { rows } = await client.query<{ t: number }>(
      'SELECT (EXTRACT(EPOCH FROM updated_at) * 1000)::float8 AS t FROM document_versions WHERE id = $1',
      [s.versionId],
    );
    return Number(rows[0]?.t);
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wraps the current fake embedder, running `before` ahead of each document call. */
function embedderWith(
  before: (opts: { onBatch?: (() => void) | undefined }) => Promise<void>,
): EmbeddingProvider {
  return {
    get model() {
      return embedder.model;
    },
    dimensions: 1024,
    embedDocuments: async (t, o = {}) => {
      await before(o);
      return embedder.embedDocuments(t, o);
    },
    embedQuery: (t, o) => embedder.embedQuery(t, o),
  };
}

describe('rate-limit pause: the job completes and a delayed successor finishes the version', () => {
  it('pauses instead of failing: version still processing, nothing written, one delayed job', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.rateLimitFailures = 1;
    embedder.rateLimitRetryAfterMs = 120_000;

    expect(await run(s)).toBe('paused');
    expect(await versionState(s)).toMatchObject({
      status: 'processing',
      storage_key: s.storageKey,
    });
    expect((await chunkStats(s)).chunks).toBe(0);
    expect(await currentVersion(s)).toBeNull();

    const queued = await ingestJobs(s.versionId);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ state: 'created', deferred: true });
    // Retry-After 120 s.
    expect(queued[0]?.delay_s).toBeGreaterThan(115);
    expect(queued[0]?.delay_s).toBeLessThanOrEqual(120);

    // The successor runs later and activates exactly one copy.
    expect(await run(s)).toBe('ready');
    const stats = await chunkStats(s);
    expect(stats.chunks).toBeGreaterThan(0);
    expect(stats.distinctOrdinals).toBe(stats.chunks);
  });

  it('resumes after Retry-After, kept between 30 s and 10 minutes (60 s without one)', () => {
    expect(resumeDelaySeconds(undefined)).toBe(60);
    expect(resumeDelaySeconds(5_000)).toBe(30);
    expect(resumeDelaySeconds(119_500)).toBe(120);
    expect(resumeDelaySeconds(3_600_000)).toBe(600);
  });

  it('a job already queued for the version (sent by reconciliation) is not duplicated', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    await withUser(pool, userId, (tx) => jobs.sendIngest(tx, { userId, versionId: s.versionId }));
    embedder.rateLimitFailures = 1;

    expect(await run(s)).toBe('paused');
    const queued = await ingestJobs(s.versionId);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.state).toBe('created');
    expect(await versionState(s)).toMatchObject({ status: 'processing' });
  });

  it('a version cancelled by a newer upload while rate limited gets no successor job', async () => {
    const userId = await createUser(pool);
    const pdf = await readFixture('text-heavy.pdf');
    const s = await upload(userId, pdf);
    const d = deps({
      embedder: embedderWith(async () => {
        await upload(userId, pdf, { documentId: s.documentId });
        throw new EmbeddingError('embedding provider returned HTTP 429', true, 429, 60_000);
      }),
    });

    expect(await run(s, d)).toBe('not_activated');
    expect((await versionState(s)).status).toBe('cancelled');
    expect(await ingestJobs(s.versionId)).toEqual([]);
  });

  it('if the successor cannot be scheduled, the job fails (pg-boss retries); the version is not left without a job', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.rateLimitFailures = 1;
    const broken = Object.create(jobs) as JobSender;
    broken.sendIngest = () => Promise.reject(new Error('queue unavailable'));

    await expect(run(s, deps({ jobs: broken }))).rejects.toThrow('queue unavailable');
    expect(await versionState(s)).toMatchObject({ status: 'processing' });
    expect(await ingestJobs(s.versionId)).toEqual([]);
  });

  it('a version still rate limited past the give-up limit is failed, not paused again', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    await withUser(pool, userId, ({ client }) =>
      client.query(
        `UPDATE document_versions SET created_at = now() - interval '25 hours' WHERE id = $1`,
        [s.versionId],
      ),
    );
    embedder.rateLimitFailures = 1;

    expect(await run(s, deps({ giveUpAfterMs: 24 * 3600_000 }))).toBe('failed');
    expect(await versionState(s)).toMatchObject({
      status: 'failed',
      error_code: 'processing_failed',
      storage_key: null,
    });
    expect(await ingestJobs(s.versionId)).toEqual([]);
    expect(await deleteFileJobs(s.storageKey)).toHaveLength(1);
  });

  it('other transient failures still throw for a pg-boss retry, as before', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    embedder.transientFailures = 1;
    await expect(run(s)).rejects.toMatchObject({ status: 503 });
    expect(await ingestJobs(s.versionId)).toEqual([]);
  });
});

describe('progress heartbeat and reconciliation', () => {
  it('refreshes updated_at after each embedding batch', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    let before = 0;
    let after = 0;
    const d = deps({
      heartbeatMs: 60_000,
      embedder: embedderWith(async ({ onBatch }) => {
        before = await updatedAtMs(s);
        await pause(20);
        onBatch?.();
        await pause(100);
        after = await updatedAtMs(s);
      }),
    });
    expect(await run(s, d)).toBe('ready');
    expect(after).toBeGreaterThan(before);
  });

  it('refreshes updated_at on a timer while the job waits (rate-limit slot, slow request)', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    let before = 0;
    let after = 0;
    const d = deps({
      heartbeatMs: 50,
      embedder: embedderWith(async () => {
        before = await updatedAtMs(s);
        await pause(300);
        after = await updatedAtMs(s);
      }),
    });
    expect(await run(s, d)).toBe('ready');
    expect(after).toBeGreaterThan(before);
  });

  it('reconciliation leaves a job that is still working alone', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    const d = deps({
      heartbeatMs: 100,
      embedder: embedderWith(async () => {
        // Longer than the stale threshold below, with the heartbeat running.
        await pause(1500);
        await runReconcile({
          pool,
          jobs,
          logger: createLogger('silent'),
          staleAfterMs: 1000,
          giveUpAfterMs: 24 * 3600_000,
        });
      }),
    });
    expect(await run(s, d)).toBe('ready');
    expect(await ingestJobs(s.versionId)).toEqual([]);
  });

  it('a crashed job (no heartbeat) goes stale and reconciliation re-sends it', async () => {
    const userId = await createUser(pool);
    const s = await upload(userId, await readFixture('text-heavy.pdf'));
    // The job claimed the version, then its worker died: nothing refreshes the version any more.
    await withUser(pool, userId, (tx) => claimVersion(tx, s.versionId));
    await pause(1500);
    await runReconcile({
      pool,
      jobs,
      logger: createLogger('silent'),
      staleAfterMs: 1000,
      giveUpAfterMs: 24 * 3600_000,
    });
    const queued = await ingestJobs(s.versionId);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.state).toBe('created');
    // The re-sent job finishes the version.
    expect(await run(s)).toBe('ready');
  });
});

describe('rate-limit pause through pg-boss', () => {
  it('the paused job completes without using a retry; its delayed successor activates once', async () => {
    const { registerWorkers } = await import('../../src/modules/jobs/worker.js');
    const { boss: workerBoss } = await startBoss('worker');
    try {
      await registerWorkers({
        boss: workerBoss,
        pool,
        storage,
        logger: createLogger('silent'),
        orphanGraceMs: 3600_000,
        embedder: embedderWith(() => Promise.resolve()),
        ingestLimits: LIMITS,
        reconcile: { staleAfterMs: 30 * 60_000, giveUpAfterMs: 24 * 3600_000 },
      });
      // Jobs left queued by earlier tests (reconciliation re-sends) run first, so that none of
      // them takes this test's scripted 429.
      await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });
      const userId = await createUser(pool);
      const s = await upload(userId, await readFixture('text-heavy.pdf'));
      embedder.rateLimitFailures = 1;
      embedder.rateLimitRetryAfterMs = 45_000;
      await withUser(pool, userId, (tx) => jobs.sendIngest(tx, { userId, versionId: s.versionId }));
      await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });

      // The first job queued its successor while it was still active (stately allows one queued
      // job beside the active one), then completed: no retry spent, nothing dead-lettered.
      let rows = await ingestJobs(s.versionId);
      expect(rows.map((r) => r.state)).toEqual(['completed', 'created']);
      expect(rows[0]?.retry_count).toBe(0);
      expect(rows[1]?.deferred).toBe(true);
      expect(rows[1]?.delay_s).toBeGreaterThan(40);
      expect(rows[1]?.delay_s).toBeLessThanOrEqual(45);
      expect(await versionState(s)).toMatchObject({ status: 'processing' });
      expect((await chunkStats(s)).chunks).toBe(0);

      // Stately + singleton key: no second queued job can be added for the version.
      expect(
        await withUser(pool, userId, (tx) =>
          jobs.sendIngest(tx, { userId, versionId: s.versionId }),
        ),
      ).toBeNull();
      expect(await ingestJobs(s.versionId)).toHaveLength(2);

      // The rate-limit window passes: make the successor due.
      await pool.query(
        `UPDATE pgboss.job SET start_after = now() WHERE name = $1 AND state = 'created'
            AND data ->> 'versionId' = $2`,
        [QUEUE.ingest, s.versionId],
      );
      await workerBoss.drain(QUEUE.ingest, { timeoutSeconds: 60 });

      rows = await ingestJobs(s.versionId);
      expect(rows.map((r) => r.state)).toEqual(['completed', 'completed']);
      expect(await versionState(s)).toMatchObject({ status: 'ready' });
      expect(await currentVersion(s)).toBe(s.versionId);
      const stats = await chunkStats(s);
      expect(stats.chunks).toBeGreaterThan(0);
      expect(stats.distinctOrdinals).toBe(stats.chunks);
      expect(
        (await jobsWhere(pool, 'versionId', s.versionId)).filter(
          (j) => j.name === QUEUE.ingestDead,
        ),
      ).toEqual([]);
    } finally {
      await workerBoss.stop({ graceful: false });
    }
  });
});
