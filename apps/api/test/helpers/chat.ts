import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type pg from 'pg';
import type { Logger } from 'pino';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/appConfig.js';
import { withUser } from '../../src/db/withUser.js';
import type {
  AnswerSegment,
  GeneratedAnswer,
  HistoryTurn,
  LlmCallOptions,
  LlmProvider,
  Passage,
  RawCitation,
  RewriteResult,
  SupportCheckResult,
  SupportClaim,
} from '../../src/providers/llm/types.js';
import { LlmError } from '../../src/providers/llm/types.js';
import { testConfig } from './http.js';
import { FakeEmbedder, fakeVector } from './ingestion.js';

export const MODEL = 'fake-embed-1';

/** Unit vector `cos` away from `base` (cosine similarity = cos), using a second direction. */
export function vectorAt(base: number[], other: number[], cos: number): number[] {
  // Gram-Schmidt: make `other` orthogonal to base, then mix.
  const dot = base.reduce((s, x, i) => s + x * (other[i] ?? 0), 0);
  const orth = other.map((x, i) => x - dot * (base[i] ?? 0));
  const n = Math.hypot(...orth) || 1;
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
  return base.map((x, i) => cos * x + (sin * (orth[i] ?? 0)) / n);
}

export interface ChunkSpec {
  /** Blocks of the chunk (sentences or rows); content is their join. */
  blocks: string[];
  vector: number[];
  kind?: 'text' | 'table';
  pageStart?: number;
  /** Page of each block; defaults to pageStart. */
  pages?: number[];
  model?: string;
}

export interface SeededDocument {
  documentId: string;
  versionId: string;
  chunkIds: string[];
}

/**
 * Inserts a document version with chunks and blocks as the user. With `documentId` the version is
 * added to that document. `current` makes it the document's current version; `status` defaults
 * to `ready` for current versions and `processing` otherwise.
 */
export async function seedDocument(
  pool: pg.Pool,
  userId: string,
  opts: {
    title?: string;
    documentId?: string;
    versionNo?: number;
    current?: boolean;
    status?: string;
    chunks: ChunkSpec[];
  },
): Promise<SeededDocument> {
  const current = opts.current ?? true;
  return withUser(pool, userId, async ({ client }) => {
    let documentId = opts.documentId;
    if (!documentId) {
      const d = await client.query<{ id: string }>(
        'INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id',
        [userId, opts.title ?? 'Handbook'],
      );
      documentId = (d.rows[0] as { id: string }).id;
    }
    const v = await client.query<{ id: string }>(
      `INSERT INTO document_versions
         (document_id, user_id, version_no, storage_key, filename, size_bytes, status, page_count)
       VALUES ($1, $2, $3, $4, 'doc.pdf', 1000, $5, 10) RETURNING id`,
      [
        documentId,
        userId,
        opts.versionNo ?? 1,
        `objects/${randomUUID()}.pdf`,
        opts.status ?? (current ? 'ready' : 'processing'),
      ],
    );
    const versionId = (v.rows[0] as { id: string }).id;
    const chunkIds: string[] = [];
    for (const [ordinal, c] of opts.chunks.entries()) {
      const pageStart = c.pageStart ?? 1;
      const pages = c.pages ?? c.blocks.map(() => pageStart);
      const content = c.blocks.join(c.kind === 'table' ? '\n' : ' ');
      const r = await client.query<{ id: string }>(
        `INSERT INTO chunks (version_id, document_id, user_id, ordinal, kind, page_start, page_end,
                             content, embed_text, embedding, embedding_model)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9::vector, $10) RETURNING id`,
        [
          versionId,
          documentId,
          userId,
          ordinal,
          c.kind ?? 'text',
          Math.min(...pages),
          Math.max(...pages),
          content,
          `[${c.vector.join(',')}]`,
          c.model ?? MODEL,
        ],
      );
      const chunkId = (r.rows[0] as { id: string }).id;
      chunkIds.push(chunkId);
      for (const [i, text] of c.blocks.entries()) {
        await client.query(
          `INSERT INTO chunk_blocks (chunk_id, user_id, block_index, page, text)
           VALUES ($1, $2, $3, $4, $5)`,
          [chunkId, userId, i, pages[i] ?? pageStart, text],
        );
      }
    }
    if (current) {
      await client.query('UPDATE documents SET current_version_id = $1 WHERE id = $2', [
        versionId,
        documentId,
      ]);
    }
    return { documentId, versionId, chunkIds };
  });
}

/**
 * Makes `newVersionId` current the way activation does (PLAN.md §11), in the given transaction
 * client: redact citing messages, delete the old chunks, supersede the old version, switch.
 */
export async function switchVersionSql(
  client: pg.PoolClient,
  documentId: string,
  newVersionId: string,
): Promise<void> {
  const old = await client.query<{ current_version_id: string | null }>(
    'SELECT current_version_id FROM documents WHERE id = $1',
    [documentId],
  );
  const oldId = old.rows[0]?.current_version_id ?? null;
  await client.query(`UPDATE document_versions SET status = 'ready' WHERE id = $1`, [newVersionId]);
  if (oldId) {
    const msgs = await client.query<{ message_id: string }>(
      'SELECT DISTINCT message_id FROM citations WHERE version_id = $1',
      [oldId],
    );
    const ids = msgs.rows.map((r) => r.message_id);
    if (ids.length) {
      await client.query(
        `UPDATE messages SET content = 'redacted', outcome = 'redacted',
                redaction_reason = 'source_replaced', retrieval_meta = NULL
          WHERE id = ANY ($1::uuid[])`,
        [ids],
      );
      await client.query('DELETE FROM citations WHERE message_id = ANY ($1::uuid[])', [ids]);
    }
    await client.query('DELETE FROM chunks WHERE version_id = $1', [oldId]);
    await client.query(
      `UPDATE document_versions SET status = 'superseded', storage_key = NULL WHERE id = $1`,
      [oldId],
    );
  }
  await client.query('UPDATE documents SET current_version_id = $1 WHERE id = $2', [
    newVersionId,
    documentId,
  ]);
}

/** A correct citation of blocks [start, end) of the passage for `chunkId`. */
export function cite(
  passages: readonly Passage[],
  chunkId: string,
  start = 0,
  end = start + 1,
): RawCitation {
  const index = passages.findIndex((p) => p.source === `chunk:${chunkId}`);
  if (index === -1) throw new Error(`chunk ${chunkId} was not sent to the model`);
  const passage = passages[index] as Passage;
  return {
    source: passage.source,
    searchResultIndex: index,
    startBlockIndex: start,
    endBlockIndex: end,
    citedText: passage.blocks.slice(start, end).join(''),
  };
}

export function reply(...segments: (string | [string, RawCitation[]])[]): GeneratedAnswer {
  const segs: AnswerSegment[] = segments.map((s) =>
    typeof s === 'string' ? { text: s, citations: [] } : { text: s[0], citations: s[1] },
  );
  return { segments: segs, stopReason: 'end_turn', model: 'fake-llm' };
}

export interface GenerateCall {
  passages: Passage[];
  question: string;
  standaloneQuery: string | null;
}

/** Scriptable LLM: records every call; answers through `onGenerate` / `onRewrite`. */
export class FakeLlm implements LlmProvider {
  readonly model = 'fake-llm';
  rewrites: { history: HistoryTurn[]; question: string }[] = [];
  generations: GenerateCall[] = [];
  onRewrite: (input: {
    history: readonly HistoryTurn[];
    question: string;
  }) => Promise<RewriteResult> = (input) =>
    Promise.resolve({ text: input.question, stopReason: 'end_turn' });
  onGenerate: (call: GenerateCall, attempt: number) => Promise<GeneratedAnswer> = () =>
    Promise.resolve(reply('STATUS: NOT_FOUND\nMISSING:\n'));

  checks: { question: string; claims: SupportClaim[] }[] = [];
  /**
   * Default: a trusting checker (cited claims `supported`, uncited ones `non_factual`), so tests
   * written before support checking keep their meaning. The lexical check still applies.
   */
  onCheck: (
    input: { question: string; claims: readonly SupportClaim[] },
    attempt: number,
  ) => Promise<SupportCheckResult> = (input) =>
    Promise.resolve({
      verdicts: input.claims.map((c) => ({
        id: c.id,
        label: c.evidence.length > 0 ? ('supported' as const) : ('non_factual' as const),
      })),
      stopReason: 'end_turn',
    });

  checkSupport(
    input: { question: string; claims: readonly SupportClaim[] },
    opts: LlmCallOptions = {},
  ): Promise<SupportCheckResult> {
    opts.signal?.throwIfAborted();
    this.checks.push({
      question: input.question,
      claims: input.claims.map((c) => ({ ...c, evidence: c.evidence.map((e) => ({ ...e })) })),
    });
    return this.onCheck(input, this.checks.length);
  }

  rewriteQuery(
    input: { history: readonly HistoryTurn[]; question: string },
    opts: LlmCallOptions = {},
  ): Promise<RewriteResult> {
    opts.signal?.throwIfAborted();
    this.rewrites.push({ history: [...input.history], question: input.question });
    return this.onRewrite(input);
  }

  generateAnswer(
    input: { passages: readonly Passage[]; question: string; standaloneQuery: string | null },
    opts: LlmCallOptions = {},
  ): Promise<GeneratedAnswer> {
    opts.signal?.throwIfAborted();
    const call: GenerateCall = {
      passages: input.passages.map((p) => ({
        source: p.source,
        title: p.title,
        blocks: [...p.blocks],
      })),
      question: input.question,
      standaloneQuery: input.standaloneQuery,
    };
    this.generations.push(call);
    return this.onGenerate(call, this.generations.length);
  }
}

export const transientLlmError = (): LlmError =>
  new LlmError('model provider returned HTTP 529', true, 529);

export function makeChatApp(
  pool: pg.Pool,
  deps: {
    embedder?: FakeEmbedder;
    llm?: FakeLlm;
    logger?: Logger;
    config?: Partial<AppConfig>;
  } = {},
): { app: Express; embedder: FakeEmbedder; llm: FakeLlm } {
  const embedder = deps.embedder ?? new FakeEmbedder(MODEL);
  const llm = deps.llm ?? new FakeLlm();
  const { app } = createApp({
    pool,
    config: testConfig(deps.config),
    embedder,
    llm,
    ...(deps.logger ? { logger: deps.logger } : {}),
  });
  return { app, embedder, llm };
}

/** The query vector the fake embedder returns for `text`. */
export const queryVector = (text: string): number[] => fakeVector(text);
