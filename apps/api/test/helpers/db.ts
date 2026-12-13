import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { loadDotenv, parseEnv, testDbEnvSchema } from '../../src/config/env.js';
import { createPool } from '../../src/db/pool.js';
import { withUser } from '../../src/db/withUser.js';

loadDotenv();
export const testEnv = parseEnv(testDbEnvSchema);

/** Pool connected as app_runtime, the role the API and worker use. */
export function runtimePool(max = 4): pg.Pool {
  return createPool(testEnv.TEST_DATABASE_URL_RUNTIME, { max, applicationName: 'rag-test' });
}

/** Pool connected as app_owner. Only for catalog inspection and roleCheck tests. */
export function ownerPool(max = 2): pg.Pool {
  return createPool(testEnv.TEST_DATABASE_URL_OWNER, { max, applicationName: 'rag-test-owner' });
}

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${randomUUID()}@example.test`;
}

/** Creates a user through auth_create_user, as the runtime does. */
export async function createUser(pool: pg.Pool, email = uniqueEmail()): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT public.auth_create_user($1, $2) AS id',
    [email, '$argon2id$v=19$m=19456,t=2,p=1$dGVzdHNhbHQ$dGVzdGhhc2g'],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('auth_create_user returned no id');
  return id;
}

export function newStorageKey(): string {
  return `objects/${randomUUID()}.pdf`;
}

export interface SeededGraph {
  userId: string;
  documentId: string;
  versionId: string;
  storageKey: string;
  chunkId: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  citationId: string;
}

/** Inserts one row in every user-owned table for `userId`, inside that user's context. */
export async function seedGraph(
  pool: pg.Pool,
  userId: string,
  opts: { withCitation?: boolean } = {},
): Promise<SeededGraph> {
  const withCitation = opts.withCitation ?? true;
  return withUser(pool, userId, async ({ client }) => {
    const one = async (sql: string, params: unknown[]): Promise<string> => {
      const { rows } = await client.query<{ id: string }>(sql, params);
      const id = rows[0]?.id;
      if (!id) throw new Error(`no id returned by: ${sql}`);
      return id;
    };
    const storageKey = newStorageKey();
    const documentId = await one(
      'INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id',
      [userId, 'Policy handbook'],
    );
    const versionId = await one(
      `INSERT INTO document_versions (document_id, user_id, version_no, storage_key, filename, size_bytes)
       VALUES ($1, $2, 1, $3, 'handbook.pdf', 1234) RETURNING id`,
      [documentId, userId, storageKey],
    );
    await client.query('UPDATE documents SET current_version_id = $1 WHERE id = $2', [
      versionId,
      documentId,
    ]);
    const chunkId = await one(
      `INSERT INTO chunks (version_id, document_id, user_id, ordinal, kind, page_start, page_end,
                           content, embed_text, embedding, embedding_model)
       VALUES ($1, $2, $3, 0, 'text', 1, 1, 'Refunds are issued within 30 days.',
               'Document: Policy handbook\nRefunds are issued within 30 days.',
               array_fill(0.01::real, ARRAY[1024])::vector, 'voyage-4')
       RETURNING id`,
      [versionId, documentId, userId],
    );
    await client.query(
      `INSERT INTO chunk_blocks (chunk_id, user_id, block_index, page, text)
       VALUES ($1, $2, 0, 1, 'Refunds are issued within 30 days.')`,
      [chunkId, userId],
    );
    const conversationId = await one(
      'INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id',
      [userId, 'Refund policy'],
    );
    const userMessageId = await one(
      `INSERT INTO messages (conversation_id, user_id, role, content)
       VALUES ($1, $2, 'user', 'What is the refund window?') RETURNING id`,
      [conversationId, userId],
    );
    const assistantMessageId = await one(
      `INSERT INTO messages (conversation_id, user_id, role, content, outcome)
       VALUES ($1, $2, 'assistant', 'Refunds are issued within 30 days [1].', 'answered') RETURNING id`,
      [conversationId, userId],
    );
    let citationId = '';
    if (withCitation) {
      citationId = await one(
        `INSERT INTO citations (message_id, user_id, document_id, version_id, chunk_id,
                                block_start, block_end, page_start, page_end, quoted_text, doc_title, version_no, ordinal)
         VALUES ($1, $2, $3, $4, $5, 0, 0, 1, 1, 'Refunds are issued within 30 days.', 'Policy handbook', 1, 1)
         RETURNING id`,
        [assistantMessageId, userId, documentId, versionId, chunkId],
      );
    }
    return {
      userId,
      documentId,
      versionId,
      storageKey,
      chunkId,
      conversationId,
      userMessageId,
      assistantMessageId,
      citationId,
    };
  });
}

/** Asserts a query fails with the given SQLSTATE. */
export async function expectSqlState(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    const actual = (err as { code?: string }).code;
    if (actual !== code) {
      throw new Error(
        `expected SQLSTATE ${code}, got ${actual ?? 'none'}: ${(err as Error).message}`,
        {
          cause: err,
        },
      );
    }
    return;
  }
  throw new Error(`expected SQLSTATE ${code}, but the query succeeded`);
}

export const USER_OWNED_TABLES = [
  'documents',
  'document_versions',
  'chunks',
  'chunk_blocks',
  'conversations',
  'messages',
  'citations',
] as const;

/** Not user data: the shared embedding rate limiter (0009), reached only through maint functions. */
export const SYSTEM_TABLES = ['embedding_rate_limits', 'embedding_rate_usage'] as const;

export const ALL_TABLES = ['users', 'sessions', ...USER_OWNED_TABLES, ...SYSTEM_TABLES] as const;

export const PERMISSION_DENIED = '42501';
export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';
export const INVALID_PARAMETER = '22023';
