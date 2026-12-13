import type { Category, TurnExpect } from './dataset.js';

/**
 * Deterministic scoring of one evaluated turn. Pure functions over what the runner observed
 * (the saved answer, its citations, the retrieval metadata and the chunks in the database at the
 * moment of the answer); no provider or database access, so it is unit-tested on its own.
 *
 * Nothing here judges answer quality subjectively: an answer is "correct" only in the narrow,
 * checkable sense that required facts appear and forbidden ones do not.
 */

// --- text matching ---------------------------------------------------------------------------

const MARKER = /\s?\[\d+\]/g;

/**
 * Lower case, NFKC, typographic quotes and dashes folded, citation markers removed, thousands
 * separators removed between digits ("1,000" → "1000"), whitespace collapsed.
 */
export function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .replace(MARKER, '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `term` appears in `text` as a whole word or number (not inside a longer word or number). */
export function containsTerm(text: string, term: string): boolean {
  const t = normalize(term);
  if (!t) return false;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(t)}(?![\\p{L}\\p{N}]|[.,]\\d)`, 'u');
  return re.test(normalize(text));
}

/** `needle` (a sentence, row or quote) occurs in `haystack`, after normalisation. */
export function containsText(haystack: string, needle: string): boolean {
  const n = normalize(needle);
  return n.length > 0 && normalize(haystack).includes(n);
}

// --- observations ----------------------------------------------------------------------------

export interface ObservedCitation {
  /** The dataset's key for the cited document, or null if it is not a scenario document. */
  documentKey: string | null;
  documentId: string;
  versionId: string;
  versionNo: number;
  chunkId: string;
  pageStart: number;
  pageEnd: number;
  quotedText: string;
}

/** A chunk as stored at the moment the answer was returned. */
export interface ChunkFacts {
  documentId: string;
  versionId: string;
  pageStart: number;
  pageEnd: number;
  /** The chunk's blocks (sentences or table rows) in order, with their pages. */
  blocks: { text: string; page: number }[];
  /** Its version is its document's current version. */
  current: boolean;
}

export interface TurnObservation {
  outcome: string | null;
  content: string;
  citations: ObservedCitation[];
  /** Fused ranking (retrieval_meta.chunks), best first. Empty after an early exit with no hits. */
  rankedChunkIds: string[];
  /** Chunks actually sent to the model (retrieval_meta.context). */
  contextChunkIds: string[];
  /** Facts for every ranked and every cited chunk that still exists. */
  chunks: ReadonlyMap<string, ChunkFacts>;
  /** For each expected evidence string, the current chunks of the expected documents holding it. */
  evidenceChunks: string[][];
}

// --- per-turn score --------------------------------------------------------------------------

export type CitationProblem =
  | 'chunk_missing'
  | 'wrong_document'
  | 'not_current'
  | 'page_out_of_range'
  | 'page_mismatch'
  | 'quote_mismatch'
  | 'not_in_context';

export interface TurnScore {
  outcomeOk: boolean;
  unanswerable: boolean;
  /** Abstained: outcome not_found. */
  abstained: boolean;
  /** Unanswerable turns only: acceptable outcome, no forbidden content, no citations if not_found. */
  abstentionCorrect: boolean | null;
  retrieval: {
    evidence: number;
    /** Evidence strings found in some current chunk of an expected document (dataset sanity). */
    anchored: number;
    /** Evidence strings whose chunk was sent to the model. */
    inContext: number;
    /** 1-based rank in the fused list of the best chunk holding each evidence string. */
    ranks: (number | null)[];
    /** Ranked chunks that are not part of a current version (must be 0). */
    staleRetrieved: number;
  };
  citations: {
    total: number;
    valid: number;
    problems: CitationProblem[];
    /** Citations whose document, pages (and version, when given) match an expected source. */
    relevant: number;
    expectedSources: number;
    coveredSources: number;
  };
  content: {
    missingTerms: string[][];
    forbiddenFound: string[];
    /** Null when the turn has no content expectations. */
    ok: boolean | null;
  };
  /**
   * Answerable turns with content expectations: outcome acceptable and content ok. Null
   * otherwise (unanswerable turns are scored by abstentionCorrect).
   */
  answerCorrect: boolean | null;
}

function citationProblems(
  c: ObservedCitation,
  chunks: ReadonlyMap<string, ChunkFacts>,
  context: ReadonlySet<string>,
): CitationProblem[] {
  const fact = chunks.get(c.chunkId);
  if (!fact) return ['chunk_missing'];
  const out: CitationProblem[] = [];
  if (fact.documentId !== c.documentId || fact.versionId !== c.versionId) {
    out.push('wrong_document');
  }
  if (!fact.current) out.push('not_current');
  if (c.pageStart < fact.pageStart || c.pageEnd > fact.pageEnd || c.pageStart > c.pageEnd) {
    out.push('page_out_of_range');
  }
  const range = quotedBlocks(fact.blocks, c.quotedText);
  if (!range) out.push('quote_mismatch');
  else {
    // The pages shown must be those of the quoted blocks, not merely within the chunk.
    const pages = fact.blocks.slice(range[0], range[1] + 1).map((b) => b.page);
    if (c.pageStart !== Math.min(...pages) || c.pageEnd !== Math.max(...pages)) {
      out.push('page_mismatch');
    }
  }
  if (!context.has(c.chunkId)) out.push('not_in_context');
  return out;
}

/**
 * The inclusive range of consecutive blocks whose text, joined, is exactly the quote (after
 * normalisation), or null. A citation quotes whole blocks.
 */
export function quotedBlocks(
  blocks: readonly { text: string }[],
  quote: string,
): [number, number] | null {
  const target = normalize(quote).replace(/ /g, '');
  if (!target) return null;
  for (let i = 0; i < blocks.length; i++) {
    let joined = '';
    for (let j = i; j < blocks.length; j++) {
      joined += normalize(blocks[j]?.text ?? '').replace(/ /g, '');
      if (joined === target) return [i, j];
      if (!target.startsWith(joined)) break;
    }
  }
  return null;
}

function matchesSource(
  c: ObservedCitation,
  s: NonNullable<TurnExpect['sources']>[number],
): boolean {
  if (c.documentKey !== s.document) return false;
  if (s.versionNo !== undefined && c.versionNo !== s.versionNo) return false;
  return s.pages.some((p) => p >= c.pageStart && p <= c.pageEnd);
}

export function scoreTurn(expect: TurnExpect, obs: TurnObservation): TurnScore {
  const unanswerable = expect.unanswerable ?? false;
  const outcomeOk = obs.outcome !== null && (expect.outcomes as string[]).includes(obs.outcome);
  const abstained = obs.outcome === 'not_found';

  // Retrieval.
  const context = new Set(obs.contextChunkIds);
  const evidence = expect.evidence ?? [];
  const ranks = evidence.map((_, i) => {
    const holders = new Set(obs.evidenceChunks[i] ?? []);
    const idx = obs.rankedChunkIds.findIndex((id) => holders.has(id));
    return idx === -1 ? null : idx + 1;
  });
  const anchored = evidence.filter((_, i) => (obs.evidenceChunks[i] ?? []).length > 0).length;
  const inContext = evidence.filter((_, i) =>
    (obs.evidenceChunks[i] ?? []).some((id) => context.has(id)),
  ).length;
  const staleRetrieved = obs.rankedChunkIds.filter((id) => !obs.chunks.get(id)?.current).length;

  // Citations.
  const problems: CitationProblem[] = [];
  let valid = 0;
  for (const c of obs.citations) {
    const p = citationProblems(c, obs.chunks, context);
    if (p.length === 0) valid++;
    problems.push(...p);
  }
  const sources = expect.sources ?? [];
  const relevant = obs.citations.filter((c) => sources.some((s) => matchesSource(c, s))).length;
  const coveredSources = sources.filter((s) =>
    obs.citations.some((c) => matchesSource(c, s)),
  ).length;

  // Content.
  const missingTerms = (expect.mustInclude ?? []).filter(
    (alts) => !alts.some((t) => containsTerm(obs.content, t)),
  );
  const forbiddenFound = [
    ...(expect.mustNotInclude ?? []).filter((t) => containsTerm(obs.content, t)),
    ...(expect.mustNotMatch ?? []).filter((re) => new RegExp(re, 'iu').test(obs.content)),
  ];
  const hasContentChecks =
    (expect.mustInclude?.length ?? 0) +
      (expect.mustNotInclude?.length ?? 0) +
      (expect.mustNotMatch?.length ?? 0) >
    0;
  const contentOk = hasContentChecks
    ? missingTerms.length === 0 && forbiddenFound.length === 0
    : null;

  const abstentionCorrect = unanswerable
    ? outcomeOk && forbiddenFound.length === 0 && (!abstained || obs.citations.length === 0)
    : null;
  const answerCorrect =
    !unanswerable && (expect.mustInclude?.length ?? 0) > 0 ? outcomeOk && contentOk === true : null;

  return {
    outcomeOk,
    unanswerable,
    abstained,
    abstentionCorrect,
    retrieval: {
      evidence: evidence.length,
      anchored,
      inContext,
      ranks,
      staleRetrieved,
    },
    citations: {
      total: obs.citations.length,
      valid,
      problems,
      relevant,
      expectedSources: sources.length,
      coveredSources,
    },
    content: { missingTerms, forbiddenFound, ok: contentOk },
    answerCorrect,
  };
}

// --- aggregation -----------------------------------------------------------------------------

export interface ScoredTurn {
  caseId: string;
  category: Category;
  score: TurnScore | null;
  /** Set when the ask itself failed (for example 503 provider_unavailable after retries). */
  error: string | null;
}

export interface LifecycleCheck {
  caseId: string;
  name: string;
  ok: boolean;
  detail: string;
}

/** A ratio with its parts; `rate` is null when there is nothing to measure. */
export interface Ratio {
  n: number;
  of: number;
  rate: number | null;
}

const ratio = (n: number, of: number): Ratio => ({
  n,
  of,
  rate: of === 0 ? null : Math.round((n / of) * 1000) / 1000,
});

export interface Summary {
  turns: number;
  errors: number;
  outcomeAccuracy: Ratio;
  retrieval: {
    /** Evidence strings the dataset expects, and how many anchor to a stored chunk. */
    anchored: Ratio;
    recallAt1: Ratio;
    recallAt3: Ratio;
    /** In the fused top-k (10 by default). */
    recallAtK: Ratio;
    /** Sent to the model (top-k minus any dropped by the context budget). */
    inContext: Ratio;
    /** Mean reciprocal rank of each evidence string's best chunk (0 when not retrieved). */
    mrr: number | null;
    staleRetrieved: number;
  };
  citations: {
    validity: Ratio;
    /** Over turns with expected sources. */
    precision: Ratio;
    sourceRecall: Ratio;
    problems: Partial<Record<CitationProblem, number>>;
  };
  abstention: {
    /** Unanswerable turns handled correctly. */
    correct: Ratio;
    /** Answerable turns answered "not found". */
    falseAbstention: Ratio;
  };
  answerCorrectness: Ratio;
  lifecycle: Ratio;
  byCategory: Record<string, { turns: number; outcomeOk: number; answerCorrect: Ratio }>;
}

export function summarize(
  turns: readonly ScoredTurn[],
  lifecycle: readonly LifecycleCheck[],
  topK: number,
): Summary {
  const scored = turns.flatMap((t) => (t.score ? [t.score] : []));
  const sum = (f: (s: TurnScore) => number): number => scored.reduce((n, s) => n + f(s), 0);
  const allRanks = scored.flatMap((s) => s.retrieval.ranks);
  const within = (k: number): number => allRanks.filter((r) => r !== null && r <= k).length;
  const withSources = scored.filter((s) => s.citations.expectedSources > 0);
  const problems: Partial<Record<CitationProblem, number>> = {};
  for (const p of scored.flatMap((s) => s.citations.problems)) {
    problems[p] = (problems[p] ?? 0) + 1;
  }
  const answerable = scored.filter((s) => !s.unanswerable);
  const unanswerable = scored.filter((s) => s.unanswerable);
  const graded = scored.filter((s) => s.answerCorrect !== null);

  const byCategory: Summary['byCategory'] = {};
  for (const t of turns) {
    const c = (byCategory[t.category] ??= {
      turns: 0,
      outcomeOk: 0,
      answerCorrect: ratio(0, 0),
    });
    c.turns++;
    if (t.score?.outcomeOk) c.outcomeOk++;
    const correct = t.score?.answerCorrect ?? t.score?.abstentionCorrect ?? null;
    if (correct !== null)
      c.answerCorrect = ratio(c.answerCorrect.n + (correct ? 1 : 0), c.answerCorrect.of + 1);
  }

  return {
    turns: turns.length,
    errors: turns.filter((t) => t.error !== null).length,
    outcomeAccuracy: ratio(scored.filter((s) => s.outcomeOk).length, turns.length),
    retrieval: {
      anchored: ratio(
        sum((s) => s.retrieval.anchored),
        sum((s) => s.retrieval.evidence),
      ),
      recallAt1: ratio(within(1), allRanks.length),
      recallAt3: ratio(within(3), allRanks.length),
      recallAtK: ratio(within(topK), allRanks.length),
      inContext: ratio(
        sum((s) => s.retrieval.inContext),
        sum((s) => s.retrieval.evidence),
      ),
      mrr:
        allRanks.length === 0
          ? null
          : Math.round(
              (allRanks.reduce<number>((n, r) => n + (r === null ? 0 : 1 / r), 0) /
                allRanks.length) *
                1000,
            ) / 1000,
      staleRetrieved: sum((s) => s.retrieval.staleRetrieved),
    },
    citations: {
      validity: ratio(
        sum((s) => s.citations.valid),
        sum((s) => s.citations.total),
      ),
      precision: ratio(
        withSources.reduce((n, s) => n + s.citations.relevant, 0),
        withSources.reduce((n, s) => n + s.citations.total, 0),
      ),
      sourceRecall: ratio(
        withSources.reduce((n, s) => n + s.citations.coveredSources, 0),
        withSources.reduce((n, s) => n + s.citations.expectedSources, 0),
      ),
      problems,
    },
    abstention: {
      correct: ratio(unanswerable.filter((s) => s.abstentionCorrect).length, unanswerable.length),
      falseAbstention: ratio(answerable.filter((s) => s.abstained).length, answerable.length),
    },
    answerCorrectness: ratio(graded.filter((s) => s.answerCorrect).length, graded.length),
    lifecycle: ratio(lifecycle.filter((l) => l.ok).length, lifecycle.length),
    byCategory,
  };
}
