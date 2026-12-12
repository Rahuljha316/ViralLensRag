import { splitSentences } from './sentences.js';
import type { Element, TableRow } from './structure.js';

/**
 * Blocks and chunks (PLAN.md §10 steps 5–6):
 * - a block is one sentence, one heading or one table row, with its page;
 * - prose chunks hold ≈ 450 tokens with a one-block overlap between consecutive chunks of the
 *   same section; a heading always starts a new chunk;
 * - table chunks hold ≈ 400 tokens; the header line is block 0 of every chunk of the table and
 *   rows are never split, so a cited row always comes with its header.
 *
 * Token counts are estimated (≈ 4 characters per token); budgets are targets, not hard limits.
 */

export interface Block {
  text: string;
  page: number;
}

export interface ChunkDraft {
  ordinal: number;
  kind: 'text' | 'table';
  pageStart: number;
  pageEnd: number;
  sectionPath: string[];
  content: string;
  embedText: string;
  blocks: Block[];
}

export const PROSE_CHUNK_TOKENS = 450;
export const TABLE_CHUNK_TOKENS = 400;
/** Most section levels kept in a chunk's path. */
const MAX_SECTION_DEPTH = 6;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface ProseBlock extends Block {
  /** Index of the paragraph or heading the block came from, for content layout. */
  group: number;
  heading: boolean;
}

/** `Document: {title} | Section: {path} | Pages {a–b}` + newline + content (PLAN.md §10 step 6). */
export function embedTextFor(
  title: string,
  sectionPath: readonly string[],
  pageStart: number,
  pageEnd: number,
  content: string,
): string {
  const parts = [`Document: ${title}`];
  if (sectionPath.length) parts.push(`Section: ${sectionPath.join(' > ')}`);
  parts.push(pageStart === pageEnd ? `Page ${pageStart}` : `Pages ${pageStart}–${pageEnd}`);
  return `${parts.join(' | ')}\n${content}`;
}

export function buildChunks(elements: readonly Element[], title: string): ChunkDraft[] {
  const chunks: ChunkDraft[] = [];
  let section: string[] = [];
  let prose: ProseBlock[] = [];
  let proseSection: string[] = [];
  let group = 0;

  const emit = (
    kind: 'text' | 'table',
    blocks: Block[],
    content: string,
    sectionPath: string[],
  ): void => {
    const pages = blocks.map((b) => b.page);
    const pageStart = Math.min(...pages);
    const pageEnd = Math.max(...pages);
    chunks.push({
      ordinal: chunks.length,
      kind,
      pageStart,
      pageEnd,
      sectionPath,
      content,
      embedText: embedTextFor(title, sectionPath, pageStart, pageEnd, content),
      blocks: blocks.map(({ text, page }) => ({ text, page })),
    });
  };

  const proseContent = (blocks: readonly ProseBlock[]): string => {
    let out = '';
    let last: ProseBlock | undefined;
    for (const b of blocks) {
      if (!last) out = b.text;
      else out += last.group === b.group ? ` ${b.text}` : `\n\n${b.text}`;
      last = b;
    }
    return out;
  };

  const flushProse = (): void => {
    if (prose.length) emit('text', prose, proseContent(prose), proseSection);
    prose = [];
  };

  const addProse = (block: ProseBlock): void => {
    if (prose.length === 0) proseSection = [...section];
    const tokens = estimateTokens(proseContent([...prose, block]));
    // With a single pending block (usually the overlap) the block is always added: progress.
    if (prose.length > 1 && tokens > PROSE_CHUNK_TOKENS) {
      const overlap = prose[prose.length - 1] as ProseBlock;
      emit('text', prose, proseContent(prose), proseSection);
      // One-block overlap with the previous chunk of the same section (never a lone heading).
      prose = overlap.heading ? [] : [overlap];
      proseSection = [...section];
    }
    prose.push(block);
  };

  for (const el of elements) {
    if (el.type === 'heading') {
      // A heading starts a new chunk, unless the pending chunk holds only headings
      // (a title directly followed by a subtitle stays together).
      if (prose.some((b) => !b.heading)) flushProse();
      section = [...section.slice(0, el.level), el.text].slice(-MAX_SECTION_DEPTH);
      proseSection = [...section];
      prose.push({ text: el.text, page: el.page, group: group++, heading: true });
      continue;
    }
    if (el.type === 'paragraph') {
      const g = group++;
      for (const s of splitSentences(el.text))
        addProse({ text: s, page: el.page, group: g, heading: false });
      continue;
    }
    // Headings directly above a table are not a chunk of their own: they are the table chunks'
    // section path, which is part of their embed_text.
    if (prose.every((b) => b.heading)) prose = [];
    else flushProse();
    for (const rows of tableGroups(el.header, el.rows)) {
      const blocks = [el.header, ...rows];
      emit('table', blocks, blocks.map((b) => b.text).join('\n'), [...section]);
    }
  }
  flushProse();
  return chunks;
}

/** Splits a table's rows into groups that fit the table budget with the header. Rows are whole. */
function tableGroups(header: TableRow, rows: readonly TableRow[]): TableRow[][] {
  if (rows.length === 0) return [[]];
  const groups: TableRow[][] = [];
  let current: TableRow[] = [];
  let tokens = estimateTokens(header.text);
  for (const row of rows) {
    const t = estimateTokens(row.text) + 1;
    if (current.length > 0 && tokens + t > TABLE_CHUNK_TOKENS) {
      groups.push(current);
      current = [];
      tokens = estimateTokens(header.text);
    }
    current.push(row);
    tokens += t;
  }
  groups.push(current);
  return groups;
}
