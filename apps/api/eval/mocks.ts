import { createHash } from 'node:crypto';
import type { EmbeddingProvider } from '../src/providers/embedding/types.js';
import type {
  AnswerSegment,
  GeneratedAnswer,
  HistoryTurn,
  LlmProvider,
  Passage,
  RewriteResult,
  SupportCheckResult,
  SupportClaim,
} from '../src/providers/llm/types.js';
import type { AskStep } from './dataset.js';
import { containsText } from './scoring.js';

/**
 * Stand-ins for the providers in the MOCKED evaluation. They make the run deterministic and free,
 * and they say nothing about how Voyage or the LLM providers behave:
 *
 * - `LexicalHashEmbedder` is a bag-of-words embedding (feature hashing of lower-cased word
 *   stems). Its cosine similarity measures word overlap, so mocked "vector" retrieval is a
 *   lexical proxy, not semantic search.
 * - `OracleLlm` is an extractive oracle: it is told the turn's expected evidence and answers by
 *   quoting, and citing, the blocks that contain it IF retrieval put them in the passages.
 *   Otherwise it says NOT_FOUND. It never invents, never detects conflicts and always passes its
 *   own support check. Mocked "answer correctness" is therefore an upper bound given retrieval;
 *   it measures the pipeline (retrieval, context, citation mapping, support checking, saving,
 *   redaction), never model accuracy.
 */

const STOPWORDS = new Set(
  (
    'a an and are as at be by can do does for from has have how in is it its of on or ' +
    'that the their there this to was what when where which who will with within'
  ).split(' '),
);

function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => !STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t));
}

export class LexicalHashEmbedder implements EmbeddingProvider {
  readonly model = 'eval-lexical-hash';
  readonly dimensions = 1024;

  embed(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    for (const t of tokens(text)) {
      const h = createHash('sha256').update(t).digest();
      const index = h.readUInt16BE(0) % this.dimensions;
      v[index] = (v[index] ?? 0) + ((h[2] ?? 0) & 1 ? 1 : -1);
    }
    const norm = Math.hypot(...v);
    // An empty text still needs a finite unit vector.
    if (norm === 0) return v.map((_, i) => (i === 0 ? 1 : 0));
    return v.map((x) => x / norm);
  }

  embedDocuments(texts: readonly string[]): Promise<number[][]> {
    return Promise.resolve(texts.map((t) => this.embed(t)));
  }

  embedQuery(text: string): Promise<number[]> {
    return Promise.resolve(this.embed(text));
  }
}

export class OracleLlm implements LlmProvider {
  readonly model = 'eval-extractive-oracle';
  /** The turn being asked; set by the runner before each ask. */
  turn: AskStep | null = null;

  rewriteQuery(input: {
    history: readonly HistoryTurn[];
    question: string;
  }): Promise<RewriteResult> {
    return Promise.resolve({
      text: this.turn?.rewriteHint ?? input.question,
      stopReason: 'end_turn',
    });
  }

  generateAnswer(input: {
    passages: readonly Passage[];
    question: string;
    standaloneQuery: string | null;
  }): Promise<GeneratedAnswer> {
    const evidence = this.turn?.expect.evidence ?? [];
    const found: AnswerSegment[] = [];
    const missing: string[] = [];
    for (const e of evidence) {
      const hit = findBlock(input.passages, e);
      if (!hit) {
        missing.push(`- ${e}\n`);
        continue;
      }
      const passage = input.passages[hit.passage] as Passage;
      const text = passage.blocks[hit.block] as string;
      found.push({
        text: `${text}\n`,
        citations: [
          {
            source: passage.source,
            searchResultIndex: hit.passage,
            startBlockIndex: hit.block,
            endBlockIndex: hit.block + 1,
            citedText: text,
          },
        ],
      });
    }
    const status = found.length === 0 ? 'NOT_FOUND' : missing.length > 0 ? 'PARTIAL' : 'ANSWERED';
    const segments: AnswerSegment[] = [
      { text: `STATUS: ${status}\n`, citations: [] },
      ...(status === 'NOT_FOUND' ? [] : found),
      {
        text: `MISSING:\n${status === 'NOT_FOUND' ? `- ${input.question}\n` : missing.join('')}`,
        citations: [],
      },
    ];
    return Promise.resolve({ segments, stopReason: 'end_turn', model: this.model });
  }

  checkSupport(input: {
    question: string;
    claims: readonly SupportClaim[];
  }): Promise<SupportCheckResult> {
    return Promise.resolve({
      verdicts: input.claims.map((c) => ({
        id: c.id,
        label: c.evidence.length > 0 ? ('supported' as const) : ('non_factual' as const),
      })),
      stopReason: 'end_turn',
    });
  }
}

function findBlock(
  passages: readonly Passage[],
  evidence: string,
): { passage: number; block: number } | null {
  for (const [i, p] of passages.entries()) {
    const j = p.blocks.findIndex((b) => containsText(b, evidence));
    if (j !== -1) return { passage: i, block: j };
  }
  return null;
}
