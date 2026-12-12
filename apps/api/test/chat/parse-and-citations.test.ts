// M4: answer parsing, citation mapping and context construction (pure; no database).
import { describe, expect, it } from 'vitest';
import { mapCitation } from '../../src/modules/chat/citations.js';
import { parseAnswer } from '../../src/modules/chat/parse.js';
import { stripMarkers, titleFromQuestion } from '../../src/modules/chat/repository.js';
import { buildContext, type ContextPassage } from '../../src/modules/retrieval/context.js';
import type { ChunkBlock, RetrievedChunk } from '../../src/modules/retrieval/search.js';
import type { AnswerSegment, RawCitation } from '../../src/providers/llm/types.js';

function chunk(id: string, extra: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    chunkId: id,
    documentId: `doc-${id}`,
    versionId: `ver-${id}`,
    versionNo: 2,
    documentTitle: `Title ${id}`,
    kind: 'text',
    pageStart: 3,
    pageEnd: 4,
    rrfScore: 0.03,
    vectorRank: 1,
    similarity: 0.8,
    ftsRank: null,
    ftsScore: null,
    ...extra,
  };
}

const BLOCKS: Record<string, ChunkBlock[]> = {
  a: [
    { index: 0, page: 3, text: 'Refunds are issued within 30 days.' },
    { index: 1, page: 3, text: 'Store credit is offered after that.' },
    { index: 2, page: 4, text: 'Gift cards are not refundable.' },
  ],
  b: [
    { index: 0, page: 7, text: 'Region | Q1 | Q2' },
    { index: 1, page: 7, text: 'North | 10 | 12' },
  ],
};

function passages(): ContextPassage[] {
  return buildContext(
    [chunk('a'), chunk('b', { kind: 'table', pageStart: 7, pageEnd: 7 })],
    new Map(Object.entries(BLOCKS)),
    100_000,
  ).passages;
}

function cit(source: string, index: number, start: number, end: number, text: string): RawCitation {
  return {
    source,
    searchResultIndex: index,
    startBlockIndex: start,
    endBlockIndex: end,
    citedText: text,
  };
}

const goodA0 = cit('chunk:a', 0, 0, 1, 'Refunds are issued within 30 days.');

describe('context construction', () => {
  it('one passage per chunk, in fused order, titled "title · vN · pages", source chunk:<id>', () => {
    const ps = passages();
    expect(ps.map((p) => p.source)).toEqual(['chunk:a', 'chunk:b']);
    expect(ps[0]?.title).toBe('Title a · v2 · pp.3–4');
    expect(ps[1]?.title).toBe('Title b · v2 · p.7');
    expect(ps[0]?.blocks).toEqual(BLOCKS.a?.map((b) => b.text));
  });

  it('skips whole chunks over the budget (never cuts one) and keeps smaller later ones', () => {
    const big = Array.from({ length: 30 }, (_, i) => ({
      index: i,
      page: 1,
      text: 'x'.repeat(300),
    }));
    const small = [{ index: 0, page: 1, text: 'short' }];
    const ctx = buildContext(
      [chunk('big'), chunk('small')],
      new Map([
        ['big', big],
        ['small', small],
      ]),
      1000,
    );
    expect(ctx.passages.map((p) => p.chunk.chunkId)).toEqual(['small']);
    expect(ctx.dropped).toEqual([{ chunkId: 'big', reason: 'over_budget' }]);
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(1000);
  });

  it('drops chunks whose blocks vanished or include an empty block', () => {
    const ctx = buildContext(
      [chunk('gone'), chunk('empty'), chunk('a')],
      new Map([
        ['empty', [{ index: 0, page: 1, text: '  ' }]],
        ['a', BLOCKS.a ?? []],
      ]),
      100_000,
    );
    expect(ctx.passages.map((p) => p.chunk.chunkId)).toEqual(['a']);
    expect(ctx.dropped.map((d) => d.reason)).toEqual(['no_blocks', 'empty_block']);
  });
});

describe('citation mapping', () => {
  it('maps a valid citation to document, version, inclusive blocks, pages and OUR text', () => {
    const ps = passages();
    expect(
      mapCitation(
        cit(
          'chunk:a',
          0,
          1,
          3,
          'Store credit is offered after that.Gift cards are not refundable.',
        ),
        ps,
      ),
    ).toEqual({
      chunkId: 'a',
      documentId: 'doc-a',
      versionId: 'ver-a',
      versionNo: 2,
      documentTitle: 'Title a',
      blockStart: 1,
      blockEnd: 2,
      pageStart: 3,
      pageEnd: 4,
      quotedText: 'Store credit is offered after that. Gift cards are not refundable.',
    });
    // Table rows are quoted one per line.
    expect(
      mapCitation(cit('chunk:b', 1, 0, 2, 'Region | Q1 | Q2\nNorth | 10 | 12'), ps)?.quotedText,
    ).toBe('Region | Q1 | Q2\nNorth | 10 | 12');
  });

  it('compares cited_text ignoring whitespace differences only', () => {
    const ps = passages();
    expect(
      mapCitation(
        cit(
          'chunk:a',
          0,
          0,
          2,
          'Refunds are issued within 30 days.\nStore credit is offered after that.',
        ),
        ps,
      ),
    ).not.toBeNull();
    expect(
      mapCitation(cit('chunk:a', 0, 0, 1, 'Refunds are issued within 60 days.'), ps),
    ).toBeNull();
  });

  it.each([
    ['unknown source', cit('chunk:zzz', 0, 0, 1, 'x')],
    ['another chunk id format', cit('a', 0, 0, 1, 'Refunds are issued within 30 days.')],
    [
      'index naming a different passage',
      cit('chunk:a', 1, 0, 1, 'Refunds are issued within 30 days.'),
    ],
    ['index out of range', cit('chunk:a', 9, 0, 1, 'Refunds are issued within 30 days.')],
    ['end past the blocks', cit('chunk:a', 0, 2, 4, 'Gift cards are not refundable.')],
    ['empty range', cit('chunk:a', 0, 1, 1, '')],
    ['negative start', cit('chunk:a', 0, -1, 1, 'Refunds are issued within 30 days.')],
    ['fractional index', cit('chunk:a', 0, 0.5, 1, 'Refunds are issued within 30 days.')],
    ['text from another block', cit('chunk:a', 0, 0, 1, 'Gift cards are not refundable.')],
  ])('rejects %s', (_name, raw) => {
    expect(mapCitation(raw, passages())).toBeNull();
  });
});

function seg(text: string, citations: RawCitation[] = []): AnswerSegment {
  return { text, citations };
}

describe('answer parsing', () => {
  it('parses status, body with [n] markers, missing items and numbered citations', () => {
    const ps = passages();
    const out = parseAnswer(
      [
        seg('STATUS: PARTIAL\n'),
        seg('Refunds are issued within 30 days', [goodA0]),
        seg('. In the North, Q2 revenue was 12', [cit('chunk:b', 1, 1, 2, 'North | 10 | 12')]),
        seg(', and again the 30 day rule', [goodA0]),
        seg('.\nMISSING:\n- Refund policy for gift cards bought abroad\n- \n'),
      ],
      ps,
    );
    expect(out).not.toBeNull();
    expect(out?.status).toBe('partial');
    expect(out?.body).toBe(
      'Refunds are issued within 30 days [1]. In the North, Q2 revenue was 12 [2], and again the 30 day rule [1].',
    );
    expect(out?.missing).toEqual(['Refund policy for gift cards bought abroad']);
    expect(out?.citations.map((c) => [c.chunkId, c.blockStart, c.blockEnd])).toEqual([
      ['a', 0, 0],
      ['b', 1, 1],
    ]);
    expect(out?.invalidCitations).toBe(0);
  });

  it('drops invalid citations (counted) and keeps the valid ones on the same text', () => {
    const out = parseAnswer(
      [
        seg('STATUS: ANSWERED\n'),
        seg('Refunds take 30 days.', [cit('chunk:evil', 0, 0, 1, 'x'), goodA0]),
        seg('\nMISSING:\n'),
      ],
      passages(),
    );
    expect(out?.body).toBe('Refunds take 30 days. [1]');
    expect(out?.citations).toHaveLength(1);
    expect(out?.invalidCitations).toBe(1);
  });

  it('places a marker before trailing whitespace of the cited segment', () => {
    const out = parseAnswer(
      [seg('STATUS: ANSWERED\n'), seg('Refunds take 30 days.\n\n', [goodA0]), seg('MISSING:')],
      passages(),
    );
    expect(out?.body).toBe('Refunds take 30 days. [1]');
    expect(out?.missing).toEqual([]);
  });

  it('NOT_FOUND has no body and no citations, but keeps missing items', () => {
    const out = parseAnswer(
      [seg('STATUS: NOT_FOUND\n'), seg('Something', [goodA0]), seg('\nMISSING:\n- the tax rate\n')],
      passages(),
    );
    expect(out).toMatchObject({
      status: 'not_found',
      body: '',
      citations: [],
      missing: ['the tax rate'],
    });
  });

  it('accepts CONFLICT and a missing MISSING section; "none" is no item', () => {
    expect(parseAnswer([seg('STATUS: CONFLICT\nA says x', [goodA0])], passages())?.status).toBe(
      'conflict',
    );
    expect(parseAnswer([seg('STATUS: ANSWERED\nx\nMISSING: none')], passages())?.missing).toEqual(
      [],
    );
    expect(parseAnswer([seg('**STATUS:** ANSWERED\nx')], passages())?.status).toBe('answered');
  });

  it('ignores citations attached to the STATUS or MISSING lines', () => {
    const out = parseAnswer(
      [seg('STATUS: ANSWERED\n', [goodA0]), seg('Body.'), seg('\nMISSING:\n- y', [goodA0])],
      passages(),
    );
    expect(out?.citations).toEqual([]);
    expect(out?.body).toBe('Body.');
  });

  it.each([
    ['no status line', 'Refunds take 30 days.'],
    ['an unknown status', 'STATUS: MAYBE\nx'],
    ['text before the status line', 'Sure! STATUS: ANSWERED\nx'],
    ['empty output', ''],
  ])('returns null for %s', (_name, text) => {
    expect(parseAnswer([seg(text)], passages())).toBeNull();
  });

  it('caps missing items at 20', () => {
    const items = Array.from({ length: 30 }, (_, i) => `- item ${i}`).join('\n');
    expect(
      parseAnswer([seg(`STATUS: PARTIAL\nx\nMISSING:\n${items}`)], passages())?.missing,
    ).toHaveLength(20);
  });
});

describe('helpers', () => {
  it('stripMarkers removes [n] markers for history', () => {
    expect(stripMarkers('A [1]. B [2][3], C.')).toBe('A. B, C.');
  });

  it('conversation titles are one line of at most 200 characters', () => {
    expect(titleFromQuestion('  What is\n the  refund\twindow? ')).toBe(
      'What is the refund window?',
    );
    const long = titleFromQuestion('x'.repeat(500));
    expect(Array.from(long)).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
  });
});
