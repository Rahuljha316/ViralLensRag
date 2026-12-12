import { IngestError } from './errors.js';
import type { RawDocument } from './pdf/extract.js';
import { buildChunks, type ChunkDraft } from './text/chunker.js';
import { buildPageLines } from './text/layout.js';
import {
  classifyDocument,
  classifyPage,
  removeRepeatedEdges,
  type PageKind,
} from './text/pages.js';
import { buildElements } from './text/structure.js';

/** Upper bound on chunks per version; far above what 500 pages of text produce. */
export const MAX_CHUNKS = 20_000;

export interface ProcessedDocument {
  pageCount: number;
  /** Image-only and unreadable pages (D14), ascending. */
  skippedPages: number[];
  textPages: number[];
  chunks: ChunkDraft[];
}

/**
 * Everything between raw extraction and embedding (PLAN.md §10 steps 3–5), as a pure function:
 * lines → header/footer removal → page classification → structure → blocks and chunks.
 *
 * Throws IngestError for documents that cannot be indexed: entirely scanned (`no_text_layer`),
 * no text at all (`no_text`), every page unparseable (`pdf_unreadable`).
 */
export function processDocument(raw: RawDocument, title: string): ProcessedDocument {
  const lined = raw.pages.map(buildPageLines);
  const { pages: cleaned } = removeRepeatedEdges(lined);

  const kinds = new Map<number, PageKind>();
  raw.pages.forEach((page, i) => {
    const lines = cleaned[i];
    if (lines) kinds.set(page.page, classifyPage(page, lines));
  });
  const classification = classifyDocument(kinds);

  if (classification.kind === 'scanned') throw new IngestError('no_text_layer', raw.numPages);
  if (classification.kind === 'unreadable') throw new IngestError('pdf_unreadable', raw.numPages);
  if (classification.kind === 'empty') throw new IngestError('no_text', raw.numPages);

  const text = new Set(classification.textPages);
  const elements = buildElements(cleaned.filter((p) => text.has(p.page)));
  const chunks = buildChunks(elements, title);
  if (chunks.length === 0) throw new IngestError('no_text', raw.numPages);
  if (chunks.length > MAX_CHUNKS) throw new IngestError('pdf_too_complex', raw.numPages);

  return {
    pageCount: raw.numPages,
    skippedPages: classification.skippedPages,
    textPages: classification.textPages,
    chunks,
  };
}
