// M4: hybrid retrieval against the real database, as app_runtime under RLS (PLAN.md §12 step 4).
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import {
  hybridSearch,
  loadBlocks,
  type HybridSearchParams,
} from '../../src/modules/retrieval/search.js';
import { MODEL, seedDocument, switchVersionSql, vectorAt } from '../helpers/chat.js';
import { createUser, runtimePool } from '../helpers/db.js';
import { fakeVector } from '../helpers/ingestion.js';

let pool: pg.Pool;
beforeAll(() => {
  pool = runtimePool();
});
afterAll(async () => {
  await pool.end();
});

const Q = fakeVector('query direction');
const at = (cos: number, seed: string): number[] => vectorAt(Q, fakeVector(seed), cos);

function search(
  userId: string,
  queryText: string,
  extra: Partial<HybridSearchParams> = {},
): ReturnType<typeof hybridSearch> {
  return withUser(pool, userId, (tx) =>
    hybridSearch(tx, {
      queryVector: Q,
      queryText,
      embeddingModel: MODEL,
      candidates: 50,
      topK: 10,
      rrfK: 60,
      ...extra,
    }),
  );
}

describe('vector search', () => {
  it('ranks chunks by cosine similarity and reports it', async () => {
    const user = await createUser(pool);
    const doc = await seedDocument(pool, user, {
      chunks: [
        { blocks: ['Alpha paragraph.'], vector: at(0.5, 'a') },
        { blocks: ['Bravo paragraph.'], vector: at(0.9, 'b') },
        { blocks: ['Charlie paragraph.'], vector: at(0.7, 'c') },
      ],
    });
    const res = await search(user, 'zzzunmatched');
    expect(res.ftsCandidates).toBe(0);
    expect(res.vectorCandidates).toBe(3);
    expect(res.chunks.map((c) => c.chunkId)).toEqual([
      doc.chunkIds[1],
      doc.chunkIds[2],
      doc.chunkIds[0],
    ]);
    expect(res.chunks.map((c) => c.vectorRank)).toEqual([1, 2, 3]);
    expect(res.chunks[0]?.similarity).toBeCloseTo(0.9, 4);
    expect(res.bestSimilarity).toBeCloseTo(0.9, 4);
    expect(res.chunks[0]).toMatchObject({
      documentId: doc.documentId,
      versionId: doc.versionId,
      versionNo: 1,
      documentTitle: 'Handbook',
      ftsRank: null,
    });
  });

  it('takes at most `candidates` vector candidates and keeps `topK` after fusion', async () => {
    const user = await createUser(pool);
    await seedDocument(pool, user, {
      chunks: Array.from({ length: 60 }, (_, i) => ({
        blocks: [`Filler paragraph number ${i}.`],
        vector: at(0.95 - i * 0.01, `f${i}`),
      })),
    });
    const res = await search(user, 'zzzunmatched');
    expect(res.vectorCandidates).toBe(50);
    expect(res.chunks).toHaveLength(10);
    // The 10 nearest, in order.
    expect(res.chunks.map((c) => c.vectorRank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const sims = res.chunks.map((c) => c.similarity ?? 0);
    expect([...sims].sort((a, b) => b - a)).toEqual(sims);
  });
});

describe('full-text search', () => {
  it('finds lexical matches even when their vectors are far, ranked by ts_rank_cd', async () => {
    const user = await createUser(pool);
    const doc = await seedDocument(pool, user, {
      chunks: [
        { blocks: ['The refund window is 30 days.'], vector: at(-0.5, 'x') },
        {
          blocks: ['Refund requests: the refund window is 30 days. Refund forms are online.'],
          vector: at(-0.6, 'y'),
        },
        { blocks: ['Office hours are 9 to 5.'], vector: at(0.2, 'z') },
      ],
    });
    const res = await search(user, 'refund window');
    expect(res.ftsCandidates).toBe(2);
    const fts = res.chunks.filter((c) => c.ftsRank !== null);
    expect(new Set(fts.map((c) => c.chunkId))).toEqual(new Set([doc.chunkIds[0], doc.chunkIds[1]]));
    expect(fts.every((c) => (c.ftsScore ?? 0) > 0)).toBe(true);
    // websearch syntax: a quoted phrase must match as a phrase.
    const phrase = await search(user, '"forms are online"');
    expect(phrase.ftsCandidates).toBe(1);
  });

  it('a query of stop words only finds nothing lexically and does not fail', async () => {
    const user = await createUser(pool);
    await seedDocument(pool, user, { chunks: [{ blocks: ['The and of.'], vector: at(0.3, 's') }] });
    const res = await search(user, 'the of and');
    expect(res.ftsCandidates).toBe(0);
    expect(res.vectorCandidates).toBe(1);
  });
});

describe('reciprocal rank fusion (k = 60)', () => {
  it('scores Σ 1/(k + rank) and ranks a chunk found by both retrievers first', async () => {
    const user = await createUser(pool);
    const doc = await seedDocument(pool, user, {
      chunks: [
        // Best vector match, no lexical match.
        { blocks: ['Completely unrelated words here.'], vector: at(0.95, 'v1') },
        // Second-best vector match and a lexical match.
        { blocks: ['Overtime is paid at time and a half.'], vector: at(0.9, 'v2') },
        // Lexical only: its vector is too far to be among the 2 vector candidates.
        { blocks: ['Overtime overtime overtime rules.'], vector: at(-0.9, 'v3') },
      ],
    });
    const res = await search(user, 'overtime', { candidates: 2 });
    expect(res.vectorCandidates).toBe(2);
    expect(res.ftsCandidates).toBe(2);
    const byId = new Map(res.chunks.map((c) => [c.chunkId, c]));
    const both = byId.get(doc.chunkIds[1] as string);
    const vecOnly = byId.get(doc.chunkIds[0] as string);
    const lexical = byId.get(doc.chunkIds[2] as string);
    expect(res.chunks[0]?.chunkId).toBe(doc.chunkIds[1]);
    expect(both).toMatchObject({ vectorRank: 2 });
    expect(both?.ftsRank).not.toBeNull();
    expect(both?.rrfScore).toBeCloseTo(1 / (60 + 2) + 1 / (60 + (both?.ftsRank ?? 0)), 10);
    expect(vecOnly?.rrfScore).toBeCloseTo(1 / 61, 10);
    expect(lexical?.vectorRank).toBeNull();
    expect(lexical?.rrfScore).toBeCloseTo(1 / (60 + (lexical?.ftsRank ?? 0)), 10);
    // Sorted by fused score, highest first.
    const scores = res.chunks.map((c) => c.rrfScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('respects a different k', async () => {
    const user = await createUser(pool);
    await seedDocument(pool, user, { chunks: [{ blocks: ['Solo.'], vector: at(0.5, 'k') }] });
    const res = await search(user, 'zzz', { rrfK: 10 });
    expect(res.chunks[0]?.rrfScore).toBeCloseTo(1 / 11, 10);
    // In both lists: both terms use the same k.
    const both = await search(user, 'solo', { rrfK: 10 });
    expect(both.chunks[0]).toMatchObject({ vectorRank: 1, ftsRank: 1 });
    expect(both.chunks[0]?.rrfScore).toBeCloseTo(2 / 11, 10);
  });
});

describe('searchability: current versions and the configured model only', () => {
  it('never returns chunks of a version that is not current, however well they match', async () => {
    const user = await createUser(pool);
    const v1 = await seedDocument(pool, user, {
      title: 'Policy',
      chunks: [{ blocks: ['Old policy: leave is 10 days.'], vector: at(0.3, 'old') }],
    });
    // A newer version still processing, with a perfect match.
    const v2 = await seedDocument(pool, user, {
      documentId: v1.documentId,
      versionNo: 2,
      current: false,
      chunks: [{ blocks: ['New policy: leave is 20 days.'], vector: at(0.99, 'new') }],
    });
    let res = await search(user, 'leave policy');
    expect(res.chunks.map((c) => c.versionId)).toEqual([v1.versionId]);

    // Failed and cancelled versions are not searchable either.
    for (const status of ['failed', 'cancelled', 'superseded']) {
      await withUser(pool, user, ({ client }) =>
        client.query('UPDATE document_versions SET status = $1 WHERE id = $2', [
          status,
          v2.versionId,
        ]),
      );
      res = await search(user, 'leave policy');
      expect(res.chunks.map((c) => c.versionId)).toEqual([v1.versionId]);
    }

    // After the switch-over only the new version is searchable.
    await withUser(pool, user, ({ client }) =>
      switchVersionSql(client, v1.documentId, v2.versionId),
    );
    res = await search(user, 'leave policy');
    expect(res.chunks.map((c) => c.versionId)).toEqual([v2.versionId]);
    expect(res.chunks[0]?.versionNo).toBe(2);
  });

  it('a document with no current version contributes nothing', async () => {
    const user = await createUser(pool);
    await seedDocument(pool, user, {
      current: false,
      chunks: [{ blocks: ['Pending text.'], vector: at(0.99, 'p') }],
    });
    const res = await search(user, 'pending text');
    expect(res).toMatchObject({
      chunks: [],
      vectorCandidates: 0,
      ftsCandidates: 0,
      bestSimilarity: null,
    });
  });

  it('only chunks embedded with the configured model are searched', async () => {
    const user = await createUser(pool);
    const doc = await seedDocument(pool, user, {
      chunks: [
        { blocks: ['Model A chunk about payroll.'], vector: at(0.9, 'ma') },
        { blocks: ['Model B chunk about payroll.'], vector: at(0.95, 'mb'), model: 'other-model' },
      ],
    });
    const res = await search(user, 'payroll');
    expect(res.chunks.map((c) => c.chunkId)).toEqual([doc.chunkIds[0]]);
    const other = await search(user, 'payroll', { embeddingModel: 'other-model' });
    expect(other.chunks.map((c) => c.chunkId)).toEqual([doc.chunkIds[1]]);
  });
});

describe('isolation', () => {
  it("never returns another user's chunks, even identical ones", async () => {
    const a = await createUser(pool);
    const b = await createUser(pool);
    const docA = await seedDocument(pool, a, {
      chunks: [{ blocks: ['Shared wording about bonuses.'], vector: at(0.99, 'same') }],
    });
    const docB = await seedDocument(pool, b, {
      chunks: [{ blocks: ['Shared wording about bonuses.'], vector: at(0.99, 'same') }],
    });
    const resA = await search(a, 'bonuses');
    const resB = await search(b, 'bonuses');
    expect(resA.chunks.map((c) => c.chunkId)).toEqual(docA.chunkIds);
    expect(resB.chunks.map((c) => c.chunkId)).toEqual(docB.chunkIds);
    // A user with no documents finds nothing at all.
    const c = await createUser(pool);
    expect((await search(c, 'bonuses')).chunks).toEqual([]);
    // Blocks of another user's chunk are invisible.
    const blocks = await withUser(pool, b, (tx) => loadBlocks(tx, docA.chunkIds));
    expect(blocks.size).toBe(0);
  });

  it('loads blocks in order with their pages', async () => {
    const user = await createUser(pool);
    const doc = await seedDocument(pool, user, {
      chunks: [{ blocks: ['One.', 'Two.', 'Three.'], pages: [4, 4, 5], vector: at(0.5, 'b') }],
    });
    const blocks = await withUser(pool, user, (tx) => loadBlocks(tx, doc.chunkIds));
    expect(blocks.get(doc.chunkIds[0] as string)).toEqual([
      { index: 0, page: 4, text: 'One.' },
      { index: 1, page: 4, text: 'Two.' },
      { index: 2, page: 5, text: 'Three.' },
    ]);
  });
});
