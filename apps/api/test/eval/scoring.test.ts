// M7: the evaluation's deterministic scoring and options, without a database or provider.
import { describe, expect, it } from 'vitest';
import type { TurnExpect } from '../../eval/dataset.js';
import { datasetCounts, datasetSchema, loadDataset } from '../../eval/dataset.js';
import {
  containsTerm,
  containsText,
  normalize,
  quotedBlocks,
  scoreTurn,
  summarize,
  type ChunkFacts,
  type ObservedCitation,
  type TurnObservation,
} from '../../eval/scoring.js';
import { EvalArgsError, parseEvalArgs, planLlm } from '../../scripts/eval-options.js';

describe('text matching', () => {
  it('normalises case, separators, dashes and citation markers', () => {
    expect(normalize('Fee: 1,000 euros [1][2] — ‘ok’')).toBe("fee: 1000 euros - 'ok'");
  });

  it('matches whole words and numbers only', () => {
    expect(containsTerm('There are 48 units [1].', '48')).toBe(true);
    expect(containsTerm('There are 148 units.', '48')).toBe(false);
    expect(containsTerm('Price 48.50 euros', '48')).toBe(false);
    expect(containsTerm('It costs 1000 euros.', '1,000')).toBe(true);
    expect(containsTerm('cut-off at 14:00.', '14:00')).toBe(true);
    expect(containsTerm('Exported goods', 'Export')).toBe(false);
  });

  it('finds a quoted block range, including a sentence split over two blocks', () => {
    const blocks = [
      { text: 'A b.' },
      { text: 'If repaired, the part' },
      { text: 'continues for six months.' },
    ];
    expect(quotedBlocks(blocks, 'If repaired, the part continues for six months.')).toEqual([1, 2]);
    expect(quotedBlocks(blocks, 'A b.')).toEqual([0, 0]);
    expect(quotedBlocks(blocks, 'the part continues')).toBeNull();
    expect(containsText('Row | 214.50 | 17', '214.50 | 17')).toBe(true);
  });
});

const CHUNK = 'c1';
const facts = (over: Partial<ChunkFacts> = {}): ChunkFacts => ({
  documentId: 'd1',
  versionId: 'v1',
  pageStart: 2,
  pageEnd: 3,
  blocks: [
    { text: 'The warranty for the repaired part', page: 2 },
    { text: 'continues for six months.', page: 3 },
    { text: 'Claims are acknowledged within two days.', page: 3 },
  ],
  current: true,
  ...over,
});
const citation = (over: Partial<ObservedCitation> = {}): ObservedCitation => ({
  documentKey: 'handbook',
  documentId: 'd1',
  versionId: 'v1',
  versionNo: 1,
  chunkId: CHUNK,
  pageStart: 3,
  pageEnd: 3,
  quotedText: 'continues for six months.',
  ...over,
});
const obs = (over: Partial<TurnObservation> = {}): TurnObservation => ({
  outcome: 'answered',
  content: 'It continues for six months [1].',
  citations: [citation()],
  rankedChunkIds: ['c0', CHUNK],
  contextChunkIds: ['c0', CHUNK],
  chunks: new Map([
    [CHUNK, facts()],
    ['c0', facts({ blocks: [{ text: 'Other.', page: 1 }], pageStart: 1, pageEnd: 1 })],
  ]),
  evidenceChunks: [[CHUNK]],
  ...over,
});
const expectation: TurnExpect = {
  outcomes: ['answered'],
  sources: [{ document: 'handbook', pages: [3] }],
  evidence: ['continues for six months.'],
  mustInclude: [['six months', '6 months']],
  reference: 'Six months.',
};

describe('scoreTurn', () => {
  it('scores a correct, well-cited answer', () => {
    const s = scoreTurn(expectation, obs());
    expect(s.outcomeOk).toBe(true);
    expect(s.answerCorrect).toBe(true);
    expect(s.citations).toMatchObject({ total: 1, valid: 1, relevant: 1, coveredSources: 1 });
    expect(s.retrieval).toMatchObject({ evidence: 1, anchored: 1, inContext: 1, ranks: [2] });
    expect(s.retrieval.staleRetrieved).toBe(0);
  });

  it('flags a citation whose pages are not those of the quoted blocks', () => {
    const s = scoreTurn(expectation, obs({ citations: [citation({ pageStart: 2, pageEnd: 2 })] }));
    expect(s.citations.problems).toEqual(['page_mismatch']);
    expect(s.citations.relevant).toBe(0);
  });

  it('flags quotes that are not whole blocks, stale versions and chunks never sent', () => {
    const s = scoreTurn(
      expectation,
      obs({
        citations: [citation({ quotedText: 'six months' })],
        contextChunkIds: ['c0'],
        chunks: new Map([[CHUNK, facts({ current: false })]]),
      }),
    );
    expect(s.citations.problems.sort()).toEqual([
      'not_current',
      'not_in_context',
      'quote_mismatch',
    ]);
    expect(s.retrieval.staleRetrieved).toBe(2);
  });

  it('flags a missing chunk and a wrong document', () => {
    expect(scoreTurn(expectation, obs({ chunks: new Map() })).citations.problems).toContain(
      'chunk_missing',
    );
    const wrong = scoreTurn(expectation, obs({ citations: [citation({ versionId: 'v9' })] }));
    expect(wrong.citations.problems).toEqual(['wrong_document']);
  });

  it('requires the expected version when the source names one', () => {
    const e: TurnExpect = {
      ...expectation,
      sources: [{ document: 'handbook', pages: [3], versionNo: 2 }],
    };
    expect(scoreTurn(e, obs()).citations.relevant).toBe(0);
  });

  it('marks missing and forbidden facts', () => {
    const e: TurnExpect = {
      ...expectation,
      mustNotInclude: ['14:00'],
      mustNotMatch: ['\\d+\\s*%'],
    };
    const s = scoreTurn(e, obs({ content: 'Until 14:00, a 20% fee [1].' }));
    expect(s.content.missingTerms).toEqual([['six months', '6 months']]);
    expect(s.content.forbiddenFound).toEqual(['14:00', '\\d+\\s*%']);
    expect(s.answerCorrect).toBe(false);
  });

  it('scores abstention on unanswerable questions', () => {
    const e: TurnExpect = { outcomes: ['not_found'], unanswerable: true, reference: 'n/a' };
    const nf = obs({ outcome: 'not_found', content: "I couldn't find this.", citations: [] });
    expect(scoreTurn(e, nf).abstentionCorrect).toBe(true);
    expect(scoreTurn(e, nf).answerCorrect).toBeNull();
    expect(scoreTurn(e, obs()).abstentionCorrect).toBe(false);
  });

  it('counts unretrieved evidence as missing from every rank', () => {
    const s = scoreTurn(expectation, obs({ rankedChunkIds: ['c0'], contextChunkIds: ['c0'] }));
    expect(s.retrieval.ranks).toEqual([null]);
    expect(s.retrieval.inContext).toBe(0);
  });
});

describe('summarize', () => {
  it('aggregates recall, MRR, precision, abstention and lifecycle', () => {
    const good = scoreTurn(expectation, obs());
    const missed = scoreTurn(
      expectation,
      obs({ rankedChunkIds: ['c0'], contextChunkIds: ['c0'], citations: [], outcome: 'not_found' }),
    );
    const s = summarize(
      [
        { caseId: 'a', category: 'direct', score: good, error: null },
        { caseId: 'b', category: 'direct', score: missed, error: null },
        { caseId: 'c', category: 'direct', score: null, error: 'HTTP 503' },
      ],
      [{ caseId: 'l', name: 'x', ok: true, detail: '' }],
      10,
    );
    expect(s.errors).toBe(1);
    expect(s.outcomeAccuracy).toEqual({ n: 1, of: 3, rate: 0.333 });
    expect(s.retrieval.recallAt1.rate).toBe(0);
    expect(s.retrieval.recallAtK).toEqual({ n: 1, of: 2, rate: 0.5 });
    expect(s.retrieval.mrr).toBe(0.25);
    expect(s.citations.precision).toEqual({ n: 1, of: 1, rate: 1 });
    expect(s.citations.sourceRecall).toEqual({ n: 1, of: 2, rate: 0.5 });
    expect(s.abstention.falseAbstention).toEqual({ n: 1, of: 2, rate: 0.5 });
    expect(s.lifecycle.rate).toBe(1);
  });
});

describe('dataset', () => {
  it('loads, and rejects references to unknown documents and non-ask redactions', () => {
    const d = loadDataset();
    expect(datasetCounts(d).asks).toBeGreaterThanOrEqual(20);
    const broken = structuredClone(d);
    const scenario = broken.scenarios[0];
    if (!scenario) throw new Error('no scenario');
    scenario.documents.push('nope');
    expect(datasetSchema.safeParse(broken).success).toBe(false);
    const life = structuredClone(d);
    const lastCase = life.scenarios.at(-1)?.cases[0];
    const step = lastCase?.steps[1];
    if (!step || !('expectRedacted' in step)) throw new Error('fixture changed');
    step.expectRedacted = [1];
    expect(datasetSchema.safeParse(life).success).toBe(false);
  });

  it('counts follow-ups only within a conversation', () => {
    const d = loadDataset();
    expect(datasetCounts(d, new Set(['followup-warranty']))).toEqual({
      cases: 1,
      asks: 2,
      followUps: 1,
    });
    expect(datasetCounts(d, new Set(['lifecycle-replace']))).toEqual({
      cases: 1,
      asks: 2,
      followUps: 0,
    });
  });
});

describe('eval options', () => {
  it('is mocked by default and live only on request, never with OpenAI unless allowed', () => {
    expect(parseEvalArgs([])).toMatchObject({
      live: false,
      delayMs: 0,
      retries: 0,
      allowFallback: false,
    });
    expect(parseEvalArgs(['--live'])).toMatchObject({
      live: true,
      delayMs: 6000,
      retries: 1,
      allowFallback: false,
    });
    expect(parseEvalArgs(['--live', '--allow-fallback']).allowFallback).toBe(true);
    expect(() => parseEvalArgs(['--allow-fallback'])).toThrow(EvalArgsError);
    expect(() => parseEvalArgs(['--bogus'])).toThrow(EvalArgsError);
    expect(parseEvalArgs(['--live', '--only=a,b', '--delay-ms=0']).only).toEqual(
      new Set(['a', 'b']),
    );
  });

  it('plans one rewrite per follow-up, one answer and one support check per question', () => {
    const plan = planLlm(
      {
        asks: 10,
        followUps: 2,
        passageChars: 4000,
        systemPromptChars: { answer: 400, support: 400, rewrite: 400 },
      },
      1,
    );
    expect(plan.requests).toEqual({ rewrite: 2, answer: 10, support: 10, total: 22 });
    expect(plan.maxRequests).toBe(22 + 10 + 22);
  });
});
