import type { RawPage } from '../pdf/extract.js';
import type { Line, PageLines } from './layout.js';

/**
 * Header/footer removal and page classification (PLAN.md §10, D14).
 */

/** Lines this close to the top or bottom of a page are header/footer candidates. */
const EDGE_LINES = 2;
/**
 * Only pages with at least this many lines have header/footer candidates: a running header or
 * footer accompanies body text, so a page holding just one or two lines is content, even if
 * another page repeats it.
 */
const MIN_LINES_FOR_EDGES = 3;
/** Minimum non-whitespace characters for a text page. */
export const MIN_TEXT_PAGE_CHARS = 20;

/** Comparison key for repeated lines: case, digits (page numbers, dates) and spacing ignored. */
export function repeatKey(text: string): string {
  return text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

/**
 * Candidate header/footer lines of a page: the first and last `EDGE_LINES` lines. A multi-cell
 * line directly followed (or, at the bottom, preceded) by a line with the same number of cells is
 * a table header or row, not a running header, and is never a candidate: producers repeat table
 * headers at the top of every continuation page.
 */
function edgeLines(lines: readonly Line[]): Line[] {
  const out = new Set<Line>();
  if (lines.length < MIN_LINES_FOR_EDGES) return [];
  const isTableLine = (i: number, neighbour: number): boolean => {
    const line = lines[i];
    const other = lines[neighbour];
    return !!line && !!other && line.cells.length >= 2 && other.cells.length === line.cells.length;
  };
  for (let i = 0; i < Math.min(EDGE_LINES, lines.length); i++) {
    if (!isTableLine(i, i + 1)) out.add(lines[i] as Line);
  }
  for (let i = Math.max(0, lines.length - EDGE_LINES); i < lines.length; i++) {
    if (!isTableLine(i, i - 1)) out.add(lines[i] as Line);
  }
  return [...out];
}

/**
 * Removes running headers and footers: edge lines whose `repeatKey` appears at the edge of at
 * least half of the pages that have text, and on at least two pages. Page numbers ("3",
 * "Page 3 of 12") are caught by the same rule, because digits are ignored in the key.
 * Returns new page objects; the input is not modified.
 */
export function removeRepeatedEdges(pages: readonly PageLines[]): {
  pages: PageLines[];
  removedKeys: string[];
} {
  const withText = pages.filter((p) => p.lines.length > 0);
  const counts = new Map<string, number>();
  for (const p of withText) {
    const keys = new Set(edgeLines(p.lines).map((l) => repeatKey(l.text)));
    for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(2, Math.ceil(withText.length / 2));
  const repeated = new Set([...counts].filter(([, n]) => n >= threshold).map(([k]) => k));
  if (repeated.size === 0) return { pages: [...pages], removedKeys: [] };
  return {
    removedKeys: [...repeated],
    pages: pages.map((p) => {
      const drop = new Set(edgeLines(p.lines).filter((l) => repeated.has(repeatKey(l.text))));
      return { ...p, lines: p.lines.filter((l) => !drop.has(l)) };
    }),
  };
}

export type PageKind = 'text' | 'image' | 'blank' | 'unreadable';

export function textChars(lines: readonly Line[]): number {
  return lines.reduce((n, l) => n + l.text.replace(/\s/g, '').length, 0);
}

/**
 * Page type after cleaning (PLAN.md §10):
 * - text: at least 20 non-whitespace characters;
 * - image: fewer, and the page draws an image;
 * - blank: fewer, and no image;
 * - unreadable: pdfjs could not parse the page (reported like an image-only page: not searchable).
 */
export function classifyPage(raw: RawPage, cleaned: PageLines): PageKind {
  if (raw.error) return 'unreadable';
  if (textChars(cleaned.lines) >= MIN_TEXT_PAGE_CHARS) return 'text';
  return raw.imageOps > 0 ? 'image' : 'blank';
}

export type DocumentKind = 'normal' | 'mixed' | 'scanned' | 'empty' | 'unreadable';

export interface Classification {
  kind: DocumentKind;
  /** Text pages, in order. */
  textPages: number[];
  /** Image-only and unreadable pages: not searchable, reported to the user (D14). */
  skippedPages: number[];
}

/**
 * Document type (D14):
 * - scanned: no text page, at least one image-only page → rejected (`no_text_layer`);
 * - unreadable: no text page, no image-only page, and some page failed to parse
 *   (`pdf_unreadable`);
 * - empty: no text page, no image-only page → rejected (`no_text`);
 * - mixed: text pages and skipped pages → processed with a warning;
 * - normal: every non-blank page is a text page.
 */
export function classifyDocument(kinds: ReadonlyMap<number, PageKind>): Classification {
  const textPages: number[] = [];
  const skippedPages: number[] = [];
  let images = 0;
  let unreadable = 0;
  for (const [page, kind] of [...kinds].sort((a, b) => a[0] - b[0])) {
    if (kind === 'text') textPages.push(page);
    if (kind === 'image' || kind === 'unreadable') skippedPages.push(page);
    if (kind === 'image') images++;
    if (kind === 'unreadable') unreadable++;
  }
  let kind: DocumentKind;
  if (textPages.length > 0) kind = skippedPages.length > 0 ? 'mixed' : 'normal';
  else if (images > 0) kind = 'scanned';
  else if (unreadable > 0) kind = 'unreadable';
  else kind = 'empty';
  return { kind, textPages, skippedPages };
}
