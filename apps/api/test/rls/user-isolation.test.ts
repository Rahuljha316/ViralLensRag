// M0 test 4: user-owned tables are isolated by RLS.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import {
  FOREIGN_KEY_VIOLATION,
  PERMISSION_DENIED,
  USER_OWNED_TABLES,
  createUser,
  expectSqlState,
  newStorageKey,
  runtimePool,
  seedGraph,
  type SeededGraph,
} from '../helpers/db.js';

const pool = runtimePool();
let a: SeededGraph;
let b: SeededGraph;

/** Primary-key-ish column per table used to look up a specific row. */
const ID_COLUMN: Record<(typeof USER_OWNED_TABLES)[number], string> = {
  documents: 'id',
  document_versions: 'id',
  chunks: 'id',
  chunk_blocks: 'chunk_id',
  conversations: 'id',
  messages: 'id',
  citations: 'id',
};

function idsOf(g: SeededGraph): Record<(typeof USER_OWNED_TABLES)[number], string> {
  return {
    documents: g.documentId,
    document_versions: g.versionId,
    chunks: g.chunkId,
    chunk_blocks: g.chunkId,
    conversations: g.conversationId,
    messages: g.assistantMessageId,
    citations: g.citationId,
  };
}

beforeAll(async () => {
  a = await seedGraph(pool, await createUser(pool));
  b = await seedGraph(pool, await createUser(pool));
});
afterAll(() => pool.end());

describe('user-owned tables', () => {
  it('return 0 rows on every table without a user context', async () => {
    for (const table of USER_OWNED_TABLES) {
      const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      expect({ table, n: rows[0]?.n }).toEqual({ table, n: 0 });
    }
    // Also inside an explicit transaction without set_config.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const table of USER_OWNED_TABLES) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        expect({ table, n: rows[0]?.n }).toEqual({ table, n: 0 });
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it("B cannot read any of A's rows; B sees only B's rows", async () => {
    const aIds = idsOf(a);
    await withUser(pool, b.userId, async ({ client }) => {
      for (const table of USER_OWNED_TABLES) {
        const col = ID_COLUMN[table];
        const own = await client.query(`SELECT 1 FROM ${table} WHERE ${col} = $1`, [aIds[table]]);
        expect({ table, rows: own.rowCount }).toEqual({ table, rows: 0 });
        const others = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE user_id <> $1`,
          [b.userId],
        );
        expect({ table, n: others.rows[0]?.n }).toEqual({ table, n: 0 });
      }
    });
    // Sanity: A does see its own rows.
    await withUser(pool, a.userId, async ({ client }) => {
      for (const table of USER_OWNED_TABLES) {
        const r = await client.query(`SELECT 1 FROM ${table} WHERE ${ID_COLUMN[table]} = $1`, [
          aIds[table],
        ]);
        expect({ table, found: (r.rowCount ?? 0) > 0 }).toEqual({ table, found: true });
      }
    });
  });

  it("B cannot update or delete A's rows (they are invisible)", async () => {
    const aIds = idsOf(a);
    await withUser(pool, b.userId, async ({ client }) => {
      for (const table of USER_OWNED_TABLES) {
        const col = ID_COLUMN[table];
        const upd = await client.query(`UPDATE ${table} SET user_id = user_id WHERE ${col} = $1`, [
          aIds[table],
        ]);
        expect({ table, updated: upd.rowCount }).toEqual({ table, updated: 0 });
      }
      // Delete children first so FK NO ACTION cannot mask the RLS result.
      for (const table of [...USER_OWNED_TABLES].reverse()) {
        const del = await client.query(`DELETE FROM ${table} WHERE ${ID_COLUMN[table]} = $1`, [
          aIds[table],
        ]);
        expect({ table, deleted: del.rowCount }).toEqual({ table, deleted: 0 });
      }
    });
    await withUser(pool, a.userId, async ({ client }) => {
      const r = await client.query('SELECT 1 FROM documents WHERE id = $1', [a.documentId]);
      expect(r.rowCount).toBe(1);
    });
  });

  it("rejects inserts with A's user_id in B's context, on every table", async () => {
    const inserts: [string, string, unknown[]][] = [
      ['documents', 'INSERT INTO documents (user_id, title) VALUES ($1, $2)', [a.userId, 'x']],
      [
        'document_versions',
        `INSERT INTO document_versions (document_id, user_id, version_no, storage_key, filename, size_bytes)
         VALUES ($1, $2, 99, $3, 'x.pdf', 1)`,
        [a.documentId, a.userId, newStorageKey()],
      ],
      [
        'chunks',
        `INSERT INTO chunks (version_id, document_id, user_id, ordinal, kind, page_start, page_end,
                             content, embed_text, embedding, embedding_model)
         VALUES ($1, $2, $3, 99, 'text', 1, 1, 'x', 'x', array_fill(0::real, ARRAY[1024])::vector, 'm')`,
        [a.versionId, a.documentId, a.userId],
      ],
      [
        'chunk_blocks',
        "INSERT INTO chunk_blocks (chunk_id, user_id, block_index, page, text) VALUES ($1, $2, 99, 1, 'x')",
        [a.chunkId, a.userId],
      ],
      ['conversations', "INSERT INTO conversations (user_id, title) VALUES ($1, 'x')", [a.userId]],
      [
        'messages',
        "INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'x')",
        [a.conversationId, a.userId],
      ],
      [
        'citations',
        `INSERT INTO citations (message_id, user_id, document_id, version_id, chunk_id, block_start,
                                block_end, page_start, page_end, quoted_text, doc_title, version_no, ordinal)
         VALUES ($1, $2, $3, $4, $5, 0, 0, 1, 1, 'x', 'x', 1, 1)`,
        [a.assistantMessageId, a.userId, a.documentId, a.versionId, a.chunkId],
      ],
    ];
    expect(inserts.map(([t]) => t)).toEqual([...USER_OWNED_TABLES]);
    for (const [, sql, params] of inserts) {
      await expectSqlState(
        withUser(pool, b.userId, ({ client }) => client.query(sql, params)),
        PERMISSION_DENIED,
      );
    }
  });

  it("rejects moving B's own rows to A (UPDATE ... SET user_id = A)", async () => {
    await expectSqlState(
      withUser(pool, b.userId, ({ client }) =>
        client.query('UPDATE conversations SET user_id = $1 WHERE id = $2', [
          a.userId,
          b.conversationId,
        ]),
      ),
      PERMISSION_DENIED,
    );
  });

  it("rejects B's rows that point at A's parents (composite foreign keys)", async () => {
    const attempts: [string, unknown[]][] = [
      [
        `INSERT INTO document_versions (document_id, user_id, version_no, storage_key, filename, size_bytes)
         VALUES ($1, $2, 99, $3, 'x.pdf', 1)`,
        [a.documentId, b.userId, newStorageKey()],
      ],
      [
        "INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'x')",
        [a.conversationId, b.userId],
      ],
      [
        "INSERT INTO chunk_blocks (chunk_id, user_id, block_index, page, text) VALUES ($1, $2, 99, 1, 'x')",
        [a.chunkId, b.userId],
      ],
      [
        `INSERT INTO citations (message_id, user_id, document_id, version_id, chunk_id, block_start,
                                block_end, page_start, page_end, quoted_text, doc_title, version_no, ordinal)
         VALUES ($1, $2, $3, $4, $5, 0, 0, 1, 1, 'x', 'x', 1, 2)`,
        [b.assistantMessageId, b.userId, a.documentId, a.versionId, a.chunkId],
      ],
      // Pointing B's document at A's version.
      ['UPDATE documents SET current_version_id = $1 WHERE id = $2', [a.versionId, b.documentId]],
    ];
    for (const [sql, params] of attempts) {
      await expectSqlState(
        withUser(pool, b.userId, ({ client }) => client.query(sql, params)),
        FOREIGN_KEY_VIOLATION,
      );
    }
    // Same error as a parent that does not exist at all: no existence oracle across users.
    await expectSqlState(
      withUser(pool, b.userId, ({ client }) =>
        client.query(
          "INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'x')",
          [randomUUID(), b.userId],
        ),
      ),
      FOREIGN_KEY_VIOLATION,
    );
  });

  it('storage keys are immutable once set (may only be released to NULL)', async () => {
    await expectSqlState(
      withUser(pool, b.userId, ({ client }) =>
        client.query('UPDATE document_versions SET storage_key = $1 WHERE id = $2', [
          newStorageKey(),
          b.versionId,
        ]),
      ),
      '23514',
    );
  });
});
