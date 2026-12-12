// M0 test 6 (V2): foreign-key cascades work under FORCE ROW LEVEL SECURITY.
import { afterAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import {
  FOREIGN_KEY_VIOLATION,
  createUser,
  expectSqlState,
  runtimePool,
  seedGraph,
} from '../helpers/db.js';

const pool = runtimePool();
afterAll(() => pool.end());

async function countsFor(userId: string, documentId: string): Promise<Record<string, number>> {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<Record<string, number>>(
      `SELECT
         (SELECT count(*)::int FROM documents WHERE id = $1) AS documents,
         (SELECT count(*)::int FROM document_versions WHERE document_id = $1) AS versions,
         (SELECT count(*)::int FROM chunks WHERE document_id = $1) AS chunks,
         (SELECT count(*)::int FROM chunk_blocks b JOIN chunks c ON c.id = b.chunk_id
            WHERE c.document_id = $1) AS blocks,
         (SELECT count(*)::int FROM chunk_blocks) AS all_blocks`,
      [documentId],
    );
    const row = rows[0];
    if (!row) throw new Error('no row');
    return row;
  });
}

describe('cascades under FORCE RLS', () => {
  it('deleting a document in withUser removes its versions, chunks and blocks', async () => {
    const userId = await createUser(pool);
    const g = await seedGraph(pool, userId, { withCitation: false });
    expect(await countsFor(userId, g.documentId)).toEqual({
      documents: 1,
      versions: 1,
      chunks: 1,
      blocks: 1,
      all_blocks: 1,
    });

    const deleted = await withUser(pool, userId, async ({ client }) => {
      return (await client.query('DELETE FROM documents WHERE id = $1', [g.documentId])).rowCount;
    });
    expect(deleted).toBe(1);
    expect(await countsFor(userId, g.documentId)).toEqual({
      documents: 0,
      versions: 0,
      chunks: 0,
      blocks: 0,
      all_blocks: 0,
    });

    // The conversation and messages are not part of the document graph and remain.
    const messages = await withUser(pool, userId, async ({ client }) => {
      return (
        await client.query('SELECT 1 FROM messages WHERE conversation_id = $1', [g.conversationId])
      ).rowCount;
    });
    expect(messages).toBe(2);
  });

  it('refuses to delete a document whose chunks are still cited (redaction must come first)', async () => {
    const userId = await createUser(pool);
    const g = await seedGraph(pool, userId, { withCitation: true });

    await expectSqlState(
      withUser(pool, userId, ({ client }) =>
        client.query('DELETE FROM documents WHERE id = $1', [g.documentId]),
      ),
      FOREIGN_KEY_VIOLATION,
    );

    await withUser(pool, userId, async ({ client }) => {
      await client.query('DELETE FROM citations WHERE message_id = $1', [g.assistantMessageId]);
      const r = await client.query('DELETE FROM documents WHERE id = $1', [g.documentId]);
      expect(r.rowCount).toBe(1);
    });
    expect((await countsFor(userId, g.documentId)).versions).toBe(0);
  });

  it('deleting a conversation removes its messages and their citations', async () => {
    const userId = await createUser(pool);
    const g = await seedGraph(pool, userId, { withCitation: true });
    const left = await withUser(pool, userId, async ({ client }) => {
      await client.query('DELETE FROM conversations WHERE id = $1', [g.conversationId]);
      const { rows } = await client.query<{ m: number; c: number }>(
        `SELECT (SELECT count(*)::int FROM messages) AS m, (SELECT count(*)::int FROM citations) AS c`,
      );
      return rows[0];
    });
    expect(left).toEqual({ m: 0, c: 0 });
  });

  it('a version cannot be deleted while it is the current version', async () => {
    const userId = await createUser(pool);
    const g = await seedGraph(pool, userId, { withCitation: false });
    await expectSqlState(
      withUser(pool, userId, ({ client }) =>
        client.query('DELETE FROM document_versions WHERE id = $1', [g.versionId]),
      ),
      FOREIGN_KEY_VIOLATION,
    );
  });
});
