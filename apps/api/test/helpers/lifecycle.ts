// M6: the whole document lifecycle against the real database, as app_runtime: real upload,
// real PDF extraction and ingestion (fake embedder), chat (scripted LLM), replacement, deletion.
import type { AskResponse, UploadResponse } from '@app/shared';
import type { Express } from 'express';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import request from 'supertest';
import { expect } from 'vitest';
import { createApp } from '../../src/app.js';
import { withUser } from '../../src/db/withUser.js';
import { createLogger } from '../../src/logger.js';
import { handleIngest, type IngestOutcome } from '../../src/modules/ingestion/ingest.js';
import { JobSender } from '../../src/modules/jobs/boss.js';
import { handleDeleteFile } from '../../src/modules/jobs/handlers.js';
import type { Passage, RawCitation } from '../../src/providers/llm/types.js';
import type { LocalDiskStorage } from '../../src/storage/LocalDiskStorage.js';
import { FakeLlm, MODEL, reply } from './chat.js';
import { removeStorage, startBoss, tempStorage } from './documents.js';
import { APP_ORIGIN, signup, testConfig, type TestUser } from './http.js';
import { FakeEmbedder } from './ingestion.js';

export const INGEST_LIMITS = {
  maxPages: 500,
  maxFileBytes: 50 * 1024 * 1024,
  extractTimeoutMs: 60_000,
  extractMaxHeapMb: 512,
};

/** A sentence of test/fixtures/pdf/text-heavy.pdf (13+ words). */
export const HANDBOOK_SENTENCE =
  'A delivery with more than two damaged pallets is placed on hold and the purchasing team is notified within one hour.';

export class Lifecycle {
  readonly llm = new FakeLlm();
  readonly embedder = new FakeEmbedder(MODEL);
  readonly jobs: JobSender;
  readonly app: Express;

  private constructor(
    readonly pool: pg.Pool,
    readonly storage: LocalDiskStorage,
    readonly boss: PgBoss,
    readonly logger: Logger,
  ) {
    this.jobs = new JobSender(boss);
    this.app = createApp({
      pool,
      config: testConfig(),
      storage,
      jobs: this.jobs,
      embedder: this.embedder,
      llm: this.llm,
      logger,
    }).app;
  }

  static async start(pool: pg.Pool, logger = createLogger('silent')): Promise<Lifecycle> {
    const storage = await tempStorage();
    const { boss } = await startBoss('api');
    return new Lifecycle(pool, storage, boss, logger);
  }

  async stop(): Promise<void> {
    await this.boss.stop({ graceful: false });
    await removeStorage(this.storage);
  }

  signup(): Promise<TestUser> {
    return signup(this.app);
  }

  async upload(
    user: TestUser,
    bytes: Buffer,
    documentId?: string,
    filename = 'handbook.pdf',
  ): Promise<UploadResponse> {
    const res = await request(this.app)
      .post(documentId ? `/api/documents/${documentId}/versions` : '/api/documents')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .attach('file', bytes, filename);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as UploadResponse;
  }

  ingest(userId: string, versionId: string, logger = this.logger): Promise<IngestOutcome> {
    return handleIngest(
      {
        pool: this.pool,
        storage: this.storage,
        jobs: this.jobs,
        embedder: this.embedder,
        logger,
        limits: INGEST_LIMITS,
      },
      { data: { userId, versionId } },
    );
  }

  /** Upload and ingest: a ready, searchable document. */
  async ready(
    user: TestUser,
    bytes: Buffer,
    documentId?: string,
    filename?: string,
  ): Promise<UploadResponse> {
    const up = await this.upload(user, bytes, documentId, filename);
    expect(await this.ingest(user.id, up.version.id)).toBe('ready');
    return up;
  }

  del(user: TestUser, documentId: string): request.Test {
    return request(this.app)
      .delete(`/api/documents/${documentId}`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie);
  }

  ask(user: TestUser, question: string, conversationId?: string): request.Test {
    return request(this.app)
      .post(conversationId ? `/api/conversations/${conversationId}/messages` : '/api/conversations')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .send({ question });
  }

  async askOk(user: TestUser, question: string, conversationId?: string): Promise<AskResponse> {
    const res = await this.ask(user, question, conversationId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as AskResponse;
  }

  /** Makes the LLM answer by citing the first sent block containing `needle`. */
  answerCiting(needle: string, text = 'The documents say so.'): void {
    this.llm.onGenerate = (call) =>
      Promise.resolve(reply('STATUS: ANSWERED\n', [text, [citeText(call.passages, needle)]]));
  }

  /** Runs the queued delete-file jobs for `keys` (as the worker would). */
  async runDeleteFiles(keys: readonly string[]): Promise<void> {
    for (const storageKey of keys) {
      await handleDeleteFile({ storage: this.storage, logger: this.logger }, { storageKey });
    }
  }

  /** The storage keys of the user's versions (RLS applies). */
  async storageKeys(userId: string): Promise<string[]> {
    return withUser(this.pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ k: string }>(
        'SELECT storage_key AS k FROM document_versions WHERE storage_key IS NOT NULL',
      );
      return rows.map((r) => r.k);
    });
  }
}

/** A correct citation of the first sent block that contains `needle`. */
export function citeText(passages: readonly Passage[], needle: string): RawCitation {
  for (const [i, p] of passages.entries()) {
    const j = p.blocks.findIndex((b) => b.includes(needle));
    if (j !== -1) {
      return {
        source: p.source,
        searchResultIndex: i,
        startBlockIndex: j,
        endBlockIndex: j + 1,
        citedText: p.blocks[j] as string,
      };
    }
  }
  throw new Error(`no block sent to the model contains: ${needle}`);
}

/** delete-file job keys queued in pgboss (any state). */
export async function queuedDeleteKeys(pool: pg.Pool, keys: readonly string[]): Promise<string[]> {
  const { rows } = await pool.query<{ k: string }>(
    `SELECT data ->> 'storageKey' AS k FROM pgboss.job
      WHERE name = 'delete-file' AND data ->> 'storageKey' = ANY ($1::text[])`,
    [keys],
  );
  return rows.map((r) => r.k).sort();
}

export interface UserRowCounts {
  documents: number;
  versions: number;
  chunks: number;
  blocks: number;
  conversations: number;
  messages: number;
  citations: number;
}

export async function rowCounts(pool: pg.Pool, userId: string): Promise<UserRowCounts> {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<UserRowCounts>(
      `SELECT (SELECT count(*) FROM documents)::int AS documents,
              (SELECT count(*) FROM document_versions)::int AS versions,
              (SELECT count(*) FROM chunks)::int AS chunks,
              (SELECT count(*) FROM chunk_blocks)::int AS blocks,
              (SELECT count(*) FROM conversations)::int AS conversations,
              (SELECT count(*) FROM messages)::int AS messages,
              (SELECT count(*) FROM citations)::int AS citations`,
    );
    return rows[0] as UserRowCounts;
  });
}

/**
 * Every place a user's document-derived text could remain, searched for `phrase`
 * (case-insensitive): chunk text and embed text, blocks, messages (content and missing items),
 * conversation titles, citations (quotes and titles), version filenames, and pg-boss job data.
 */
export async function findText(pool: pg.Pool, userId: string, phrase: string): Promise<string[]> {
  const like = `%${phrase.toLowerCase()}%`;
  const found = await withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<{ place: string }>(
      `SELECT 'chunks' AS place FROM chunks WHERE lower(content) LIKE $1 OR lower(embed_text) LIKE $1
       UNION ALL SELECT 'chunk_blocks' FROM chunk_blocks WHERE lower(text) LIKE $1
       UNION ALL SELECT 'messages' FROM messages
                  WHERE lower(content) LIKE $1 OR lower(array_to_string(missing_info, ' ')) LIKE $1
                     OR lower(coalesce(retrieval_meta::text, '')) LIKE $1
       UNION ALL SELECT 'conversations' FROM conversations WHERE lower(title) LIKE $1
       UNION ALL SELECT 'citations' FROM citations
                  WHERE lower(quoted_text) LIKE $1 OR lower(doc_title) LIKE $1
       UNION ALL SELECT 'documents' FROM documents WHERE lower(title) LIKE $1`,
      [like],
    );
    return rows.map((r) => r.place);
  });
  const jobs = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM pgboss.job WHERE lower(data::text) LIKE $1',
    [like],
  );
  return (jobs.rows[0]?.n ?? 0) > 0 ? [...found, 'pgboss.job'] : found;
}
