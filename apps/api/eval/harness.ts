import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AskResponse, UploadResponse } from '@app/shared';
import type { Express } from 'express';
import type pg from 'pg';
import { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_CHAT_CONFIG, type AppConfig, type ChatConfig } from '../src/config/appConfig.js';
import { withUser } from '../src/db/withUser.js';
import { handleIngest, type IngestOutcome } from '../src/modules/ingestion/ingest.js';
import { JobSender, bossOptions, ensureQueues } from '../src/modules/jobs/boss.js';
import { DEFAULT_INGEST_EXPIRE_SECONDS } from '../src/modules/jobs/queues.js';
import type { EmbeddingProvider } from '../src/providers/embedding/types.js';
import type { LlmProvider } from '../src/providers/llm/types.js';
import { LocalDiskStorage } from '../src/storage/LocalDiskStorage.js';
import type { ChunkFacts } from './scoring.js';

/**
 * The evaluation environment: the real Express app (auth, upload, chat, deletion), the real
 * ingest job (PDF extraction, chunking, embedding, activation), pg-boss and a temporary storage
 * root, against a migrated database, as app_runtime. Only the embedding and LLM providers are
 * chosen by the caller: mocks for the mocked run, Voyage and the configured LLM for the live run.
 *
 * Independent of Vitest so the live script can use it too.
 */

const ORIGIN = 'http://localhost:3000';

export interface EvalUser {
  id: string;
  cookie: string;
}

export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(`HTTP ${status}${code ? ` ${code}` : ''}`);
  }
}

function evalConfig(chat: Partial<ChatConfig>): AppConfig {
  return {
    secureCookies: false,
    appOrigins: [ORIGIN],
    trustProxy: 'loopback',
    sessionTtlHours: 24,
    loginRateLimitPer15Min: 1000,
    signupRateLimitPerHour: 1000,
    uploads: {
      maxFileBytes: 50 * 1024 * 1024,
      maxDocumentsPerUser: 50,
      maxStorageBytesPerUser: 500 * 1024 * 1024,
      uploadRateLimitPerHour: 1000,
      transactionTimeoutMs: 60_000,
    },
    chat: { ...DEFAULT_CHAT_CONFIG, rateLimitPerHour: 10_000, ...chat },
  };
}

export class EvalEnv {
  readonly app: Express;
  readonly jobs: JobSender;
  readonly chat: ChatConfig;

  private constructor(
    readonly pool: pg.Pool,
    readonly boss: PgBoss,
    readonly storage: LocalDiskStorage,
    readonly embedder: EmbeddingProvider,
    readonly llm: LlmProvider,
    readonly logger: Logger,
    chat: Partial<ChatConfig>,
  ) {
    this.jobs = new JobSender(boss);
    const config = evalConfig(chat);
    this.chat = config.chat;
    this.app = createApp({ pool, config, storage, jobs: this.jobs, embedder, llm, logger }).app;
  }

  static async start(opts: {
    pool: pg.Pool;
    /** app_runtime connection string, for pg-boss. */
    runtimeUrl: string;
    embedder: EmbeddingProvider;
    llm: LlmProvider;
    logger: Logger;
    chat?: Partial<ChatConfig>;
  }): Promise<EvalEnv> {
    const storage = new LocalDiskStorage(await mkdtemp(join(tmpdir(), 'rag-eval-')));
    await storage.init();
    const boss = new PgBoss({ ...bossOptions(opts.runtimeUrl, 'api'), max: 2 });
    boss.on('error', () => undefined);
    await boss.start();
    await ensureQueues(boss, { ingestExpireInSeconds: DEFAULT_INGEST_EXPIRE_SECONDS });
    return new EvalEnv(
      opts.pool,
      boss,
      storage,
      opts.embedder,
      opts.llm,
      opts.logger,
      opts.chat ?? {},
    );
  }

  async stop(): Promise<void> {
    await this.boss.stop({ graceful: false });
    await rm(this.storage.root, { recursive: true, force: true });
  }

  async signup(label: string): Promise<EvalUser> {
    const res = await request(this.app)
      .post('/api/auth/signup')
      .set('Origin', ORIGIN)
      .send({
        email: `eval-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`,
        password: 'evaluation password 1',
      });
    if (res.status !== 201) throw new HttpError(res.status, errorCode(res.body));
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    const cookie = (raw ?? []).map((c) => c.split(';')[0]).find((c) => c?.startsWith('session='));
    if (!cookie) throw new Error('signup set no session cookie');
    return { id: (res.body as { user: { id: string } }).user.id, cookie };
  }

  async upload(
    user: EvalUser,
    bytes: Buffer,
    filename: string,
    documentId?: string,
  ): Promise<UploadResponse> {
    const res = await request(this.app)
      .post(documentId ? `/api/documents/${documentId}/versions` : '/api/documents')
      .set('Origin', ORIGIN)
      .set('Cookie', user.cookie)
      .attach('file', bytes, filename);
    if (res.status !== 201) throw new HttpError(res.status, errorCode(res.body));
    return res.body as UploadResponse;
  }

  /** Runs the ingest job for a version, as the worker would. */
  ingest(userId: string, versionId: string): Promise<IngestOutcome> {
    return handleIngest(
      {
        pool: this.pool,
        storage: this.storage,
        jobs: this.jobs,
        embedder: this.embedder,
        logger: this.logger,
        limits: {
          maxPages: 500,
          maxFileBytes: 50 * 1024 * 1024,
          extractTimeoutMs: 120_000,
          extractMaxHeapMb: 1024,
        },
      },
      { data: { userId, versionId } },
    );
  }

  async ask(user: EvalUser, question: string, conversationId: string | null): Promise<AskResponse> {
    const res = await request(this.app)
      .post(conversationId ? `/api/conversations/${conversationId}/messages` : '/api/conversations')
      .set('Origin', ORIGIN)
      .set('Cookie', user.cookie)
      .send({ question });
    if (res.status !== 201) throw new HttpError(res.status, errorCode(res.body));
    return res.body as AskResponse;
  }

  async deleteDocument(user: EvalUser, documentId: string): Promise<void> {
    const res = await request(this.app)
      .delete(`/api/documents/${documentId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', user.cookie);
    if (res.status !== 200) throw new HttpError(res.status, errorCode(res.body));
  }

  /** The answer's stored retrieval metadata (ids and scores only). */
  async retrievalMeta(userId: string, messageId: string): Promise<Record<string, unknown> | null> {
    return withUser(this.pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ m: Record<string, unknown> | null }>(
        'SELECT retrieval_meta AS m FROM messages WHERE id = $1',
        [messageId],
      );
      return rows[0]?.m ?? null;
    });
  }

  /** Facts about the given chunks, as stored now (RLS applies). */
  async chunkFacts(userId: string, chunkIds: readonly string[]): Promise<Map<string, ChunkFacts>> {
    const out = new Map<string, ChunkFacts>();
    if (chunkIds.length === 0) return out;
    await withUser(this.pool, userId, async ({ client }) => {
      const { rows } = await client.query<{
        id: string;
        document_id: string;
        version_id: string;
        page_start: number;
        page_end: number;
        current: boolean;
        blocks: { text: string; page: number }[];
      }>(
        `SELECT c.id, c.document_id, c.version_id, c.page_start, c.page_end,
                (d.current_version_id = c.version_id) AS current,
                (SELECT json_agg(json_build_object('text', b.text, 'page', b.page)
                                 ORDER BY b.block_index)
                   FROM chunk_blocks b WHERE b.chunk_id = c.id) AS blocks
           FROM chunks c JOIN documents d ON d.id = c.document_id
          WHERE c.id = ANY ($1::uuid[])`,
        [chunkIds],
      );
      for (const r of rows) {
        out.set(r.id, {
          documentId: r.document_id,
          versionId: r.version_id,
          pageStart: r.page_start,
          pageEnd: r.page_end,
          blocks: r.blocks,
          current: r.current,
        });
      }
    });
    return out;
  }

  /**
   * Current chunks of the given documents that hold each evidence string, matched block by block
   * (and across adjacent blocks, for a sentence the extractor split at a page break).
   */
  async evidenceChunks(
    userId: string,
    documentIds: readonly string[],
    evidence: readonly string[],
    contains: (haystack: string, needle: string) => boolean,
  ): Promise<string[][]> {
    if (evidence.length === 0) return [];
    const chunks = await withUser(this.pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ id: string; blocks: string[] }>(
        `SELECT c.id, array_agg(b.text ORDER BY b.block_index) AS blocks
           FROM chunks c
           JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id
           JOIN chunk_blocks b ON b.chunk_id = c.id
          WHERE c.document_id = ANY ($1::uuid[])
          GROUP BY c.id`,
        [documentIds],
      );
      return rows;
    });
    return evidence.map((e) =>
      chunks
        .filter((c) => c.blocks.some((b) => contains(b, e)) || contains(c.blocks.join(' '), e))
        .map((c) => c.id),
    );
  }

  async messageStates(
    userId: string,
    messageIds: readonly string[],
  ): Promise<Map<string, { outcome: string | null; citations: number }>> {
    return withUser(this.pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ id: string; outcome: string | null; n: number }>(
        `SELECT m.id, m.outcome, (SELECT count(*)::int FROM citations c WHERE c.message_id = m.id) AS n
           FROM messages m WHERE m.id = ANY ($1::uuid[])`,
        [messageIds],
      );
      return new Map(rows.map((r) => [r.id, { outcome: r.outcome, citations: r.n }]));
    });
  }

  /** Places in the user's data that still contain `text` (case-insensitive). */
  async placesContaining(userId: string, text: string): Promise<string[]> {
    const like = `%${text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return withUser(this.pool, userId, async ({ client }) => {
      const { rows } = await client.query<{ place: string }>(
        `SELECT 'chunks' AS place FROM chunks WHERE lower(content) LIKE $1 OR lower(embed_text) LIKE $1
         UNION ALL SELECT 'chunk_blocks' FROM chunk_blocks WHERE lower(text) LIKE $1
         UNION ALL SELECT 'messages' FROM messages
                    WHERE role = 'assistant' AND (lower(content) LIKE $1
                       OR lower(array_to_string(missing_info, ' ')) LIKE $1)
         UNION ALL SELECT 'citations' FROM citations WHERE lower(quoted_text) LIKE $1`,
        [like],
      );
      return [...new Set(rows.map((r) => r.place))];
    });
  }
}

function errorCode(body: unknown): string | undefined {
  const err = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof err?.code === 'string' ? err.code : undefined;
}
