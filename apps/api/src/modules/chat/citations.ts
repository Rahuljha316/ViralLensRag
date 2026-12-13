import type { ContextPassage } from '../retrieval/context.js';
import type { RawCitation } from '../../providers/llm/types.js';

/**
 * Citation mapping (PLAN.md §12 step 7, D8). A citation from the model is only a pointer; it is
 * accepted when it points into THIS request's passages and agrees with them:
 * - `source` names a passage of this request, and `searchResultIndex` names the same passage;
 * - block indices are integers with 0 <= start < end <= number of blocks (end is exclusive);
 * - `citedText` equals the cited blocks' text (whitespace-insensitive). The provider contract
 *   (providers/llm/contract.ts) fills it from the passages sent for an in-range pointer and
 *   leaves it empty otherwise, for Gemini and OpenAI alike.
 * Accepted citations are rebuilt from OUR stored data (ids, version, pages, quoted text), never
 * from the model's strings. A valid pointer is not semantic proof the sentence is supported;
 * that check is M5 (D9).
 */
export interface MappedCitation {
  chunkId: string;
  documentId: string;
  versionId: string;
  versionNo: number;
  documentTitle: string;
  /** Inclusive block range in the chunk. */
  blockStart: number;
  blockEnd: number;
  pageStart: number;
  pageEnd: number;
  quotedText: string;
}

const squash = (text: string): string => text.replace(/\s+/g, '');

export function mapCitation(
  raw: RawCitation,
  passages: readonly ContextPassage[],
): MappedCitation | null {
  const passage = passages.find((p) => p.source === raw.source);
  if (!passage) return null;
  if (passages[raw.searchResultIndex] !== passage) return null;
  const { startBlockIndex: start, endBlockIndex: end } = raw;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end <= start || end > passage.blockList.length) return null;
  const cited = passage.blockList.slice(start, end);
  const joined = cited.map((b) => b.text);
  if (squash(raw.citedText) !== squash(joined.join(''))) return null;
  const pages = cited.map((b) => b.page);
  const { chunk } = passage;
  return {
    chunkId: chunk.chunkId,
    documentId: chunk.documentId,
    versionId: chunk.versionId,
    versionNo: chunk.versionNo,
    documentTitle: chunk.documentTitle,
    blockStart: start,
    blockEnd: end - 1,
    pageStart: Math.min(...pages),
    pageEnd: Math.max(...pages),
    quotedText: joined.join(chunk.kind === 'table' ? '\n' : ' '),
  };
}

export function citationKey(c: MappedCitation): string {
  return `${c.chunkId}:${c.blockStart}:${c.blockEnd}`;
}
