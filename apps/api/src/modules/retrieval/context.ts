import type { Passage } from '../../providers/llm/types.js';
import type { ChunkBlock, RetrievedChunk } from './search.js';

/**
 * Context construction (PLAN.md §12 step 6): turns the fused chunks into the passages sent to the
 * model, one `search_result` per chunk, within an estimated-token budget.
 */

/** A passage together with what it was built from; the key for mapping citations back. */
export interface ContextPassage extends Passage {
  chunk: RetrievedChunk;
  blockList: readonly ChunkBlock[];
}

/** Same rough estimate as the embedding batcher (≈ 3 characters per token): conservative. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

/** Overhead per search_result block beyond its text (type, source, title, citation config). */
const PASSAGE_OVERHEAD_TOKENS = 40;

export function passageSource(chunkId: string): string {
  return `chunk:${chunkId}`;
}

export function pageLabel(start: number, end: number): string {
  return start === end ? `p.${start}` : `pp.${start}–${end}`;
}

export function passageTitle(chunk: RetrievedChunk): string {
  return `${chunk.documentTitle} · v${chunk.versionNo} · ${pageLabel(chunk.pageStart, chunk.pageEnd)}`;
}

export interface BuiltContext {
  passages: ContextPassage[];
  /** Chunks left out: no blocks (changed since retrieval), an empty block, or over budget. */
  dropped: { chunkId: string; reason: 'no_blocks' | 'empty_block' | 'over_budget' }[];
  estimatedTokens: number;
}

/**
 * Keeps chunks in fused order while they fit in `maxTokens`. A chunk that does not fit is skipped
 * whole (never cut: a partial chunk would misstate what the document says, and block indices
 * must stay aligned with the stored blocks), and smaller chunks after it may still be added.
 */
export function buildContext(
  chunks: readonly RetrievedChunk[],
  blocks: ReadonlyMap<string, readonly ChunkBlock[]>,
  maxTokens: number,
): BuiltContext {
  const passages: ContextPassage[] = [];
  const dropped: BuiltContext['dropped'] = [];
  let used = 0;
  for (const chunk of chunks) {
    const list = blocks.get(chunk.chunkId) ?? [];
    if (list.length === 0) {
      dropped.push({ chunkId: chunk.chunkId, reason: 'no_blocks' });
      continue;
    }
    // Search result text blocks must be non-empty; never drop a single block (indices shift).
    if (list.some((b) => b.text.trim().length === 0)) {
      dropped.push({ chunkId: chunk.chunkId, reason: 'empty_block' });
      continue;
    }
    const title = passageTitle(chunk);
    const cost =
      PASSAGE_OVERHEAD_TOKENS +
      estimateTokens(title) +
      list.reduce((n, b) => n + estimateTokens(b.text), 0);
    if (used + cost > maxTokens) {
      dropped.push({ chunkId: chunk.chunkId, reason: 'over_budget' });
      continue;
    }
    used += cost;
    passages.push({
      source: passageSource(chunk.chunkId),
      title,
      blocks: list.map((b) => b.text),
      chunk,
      blockList: list,
    });
  }
  return { passages, dropped, estimatedTokens: used };
}
