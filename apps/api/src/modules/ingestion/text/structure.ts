import type { Cell, Line, PageLines } from './layout.js';

/**
 * Reading-order structure of the text pages (PLAN.md §10 steps 4–5): headings (giving section
 * paths), paragraphs and table regions. Heuristic and documented as such:
 *
 * - Tables: 3+ consecutive lines with the same number (≥ 2) of cells whose column spans overlap.
 *   The first line is the header. A table continuing on the next page is a separate table there.
 * - Headings: single-cell lines set noticeably larger than the body text. Level by size rank.
 * - Paragraphs: broken by vertical gaps wider than the document's usual line spacing, font size
 *   changes, list markers and page ends.
 *
 * Multi-column layouts, merged or multi-line cells and same-size bold headings are not handled.
 */

export interface HeadingElement {
  type: 'heading';
  level: number;
  text: string;
  page: number;
}
export interface ParagraphElement {
  type: 'paragraph';
  text: string;
  page: number;
}
export interface TableRow {
  text: string;
  page: number;
}
export interface TableElement {
  type: 'table';
  page: number;
  header: TableRow;
  rows: TableRow[];
}
export type Element = HeadingElement | ParagraphElement | TableElement;

/** Minimum rows (header included) for a table region. */
export const MIN_TABLE_LINES = 3;
/** A line at least this much larger than the body size can be a heading. */
const HEADING_SIZE_RATIO = 1.15;
const MAX_HEADING_CHARS = 150;
const MAX_HEADING_WORDS = 20;
/** Consecutive table rows are at most this many font sizes apart. */
const MAX_ROW_GAP_EM = 5;

const LIST_MARKER = /^(?:[•▪◦‣∙·●○■□–—*-]|\(?\d{1,3}[.)]|\(?[a-z][.)]|\(?[ivx]{1,5}[.)])\s/i;

/** The most common font size, weighted by characters. */
export function bodyFontSize(pages: readonly PageLines[]): number {
  const weights = new Map<number, number>();
  for (const p of pages)
    for (const l of p.lines)
      weights.set(l.fontSize, (weights.get(l.fontSize) ?? 0) + l.text.length);
  let size = 0;
  let best = -1;
  for (const [s, w] of weights) {
    if (w > best) {
      best = w;
      size = s;
    }
  }
  return size;
}

function isHeadingCandidate(line: Line, body: number): boolean {
  if (line.cells.length !== 1 || body <= 0) return false;
  if (line.fontSize < body * HEADING_SIZE_RATIO) return false;
  const text = line.text;
  if (text.length > MAX_HEADING_CHARS || !/\p{L}/u.test(text) || /[,;]$/.test(text)) return false;
  return text.split(/\s+/).length <= MAX_HEADING_WORDS;
}

function spansOverlap(a0: number, a1: number, b0: number, b1: number, tol: number): boolean {
  return a0 <= b1 + tol && a1 >= b0 - tol;
}

/** Lines of one table row whose cells wrap are at most this many font sizes apart. */
const ROW_LINE_EM = 1.6;

/**
 * A table row candidate: one line, or the consecutive lines of one row whose cells wrap.
 *
 * Two consecutive lines belong to the same row when they are close (≤ 1.6 em) and their leftmost
 * cells do not overlap horizontally: one of them leaves the first column empty. That covers a
 * label vertically centred beside a multi-line cell, a cell whose first line is above its label,
 * the wrapped tail of a later column, and a wrapping label. Prose never merges (every prose line
 * starts at the margin, so leftmost cells overlap), and neither do separate rows that each fill
 * the first column.
 *
 * Groups are used for table detection only; lines outside detected tables are read as before.
 */
interface RowGroup {
  /** Line indices [start, end). */
  start: number;
  end: number;
  top: number;
  bottom: number;
  fontSize: number;
  cells: Cell[];
}

/** Merges the cells of a group's lines into columns by horizontal overlap, top line first. */
function mergeCells(lines: readonly Line[], tol: number): Cell[] {
  const all = lines.flatMap((l, order) => l.cells.map((c) => ({ ...c, order })));
  all.sort((p, q) => p.x0 - q.x0);
  const columns: Array<{ x0: number; x1: number; parts: Array<{ text: string; order: number }> }> =
    [];
  for (const c of all) {
    const col = columns[columns.length - 1];
    if (col && c.x0 <= col.x1 + tol) {
      col.x1 = Math.max(col.x1, c.x1);
      col.parts.push(c);
    } else {
      columns.push({ x0: c.x0, x1: c.x1, parts: [c] });
    }
  }
  return columns.map((col) => ({
    x0: col.x0,
    x1: col.x1,
    text: joinLines(col.parts.sort((p, q) => p.order - q.order).map((p) => p.text)),
  }));
}

export function groupRows(lines: readonly Line[]): RowGroup[] {
  const groups: RowGroup[] = [];
  let i = 0;
  while (i < lines.length) {
    const first = lines[i] as Line;
    const members: Line[] = [first];
    let j = i + 1;
    while (j < lines.length) {
      const prev = members[members.length - 1] as Line;
      const line = lines[j] as Line;
      const em = Math.max(prev.fontSize, line.fontSize);
      const a = prev.cells[0] as Cell;
      const b = line.cells[0] as Cell;
      const sameRow =
        prev.y - line.y <= ROW_LINE_EM * em && !spansOverlap(a.x0, a.x1, b.x0, b.x1, 0);
      if (!sameRow) break;
      members.push(line);
      j++;
    }
    const em = Math.max(...members.map((l) => l.fontSize));
    groups.push({
      start: i,
      end: j,
      top: first.y,
      bottom: (members[members.length - 1] as Line).y,
      fontSize: em,
      cells: members.length === 1 ? first.cells : mergeCells(members, 0.5 * em),
    });
    i = j;
  }
  return groups;
}

/**
 * Whether row cells line up with the column spans seen so far: each cell overlaps its column,
 * or stays inside its column's gutters (after the previous column, before the next one), which
 * accepts headers centred over left-aligned data.
 */
function alignedWith(
  cells: readonly Cell[],
  spans: ReadonlyArray<[number, number]>,
  tol: number,
): boolean {
  return cells.every((c, k) => {
    const span = spans[k] as [number, number];
    if (spansOverlap(c.x0, c.x1, span[0], span[1], tol)) return true;
    const prev = spans[k - 1];
    const next = spans[k + 1];
    return (!prev || c.x0 > prev[1]) && (!next || c.x1 < next[0]);
  });
}

export interface TableRegion {
  /** Line indices [start, end). */
  start: number;
  end: number;
  /** Cell texts per row, header first. */
  rows: string[][];
}

/**
 * Table regions of one page: 3+ row groups with the same number (≥ 2) of aligned cells, rows at
 * most `MAX_ROW_GAP_EM` apart.
 */
export function findTableRegions(lines: readonly Line[]): TableRegion[] {
  const groups = groupRows(lines);
  const regions: TableRegion[] = [];
  let i = 0;
  while (i < groups.length) {
    const first = groups[i] as RowGroup;
    const n = first.cells.length;
    if (n < 2) {
      i++;
      continue;
    }
    const spans = first.cells.map((c) => [c.x0, c.x1] as [number, number]);
    let j = i + 1;
    while (j < groups.length) {
      const prev = groups[j - 1] as RowGroup;
      const g = groups[j] as RowGroup;
      if (g.cells.length !== n) break;
      if (prev.bottom - g.top > MAX_ROW_GAP_EM * Math.max(prev.fontSize, g.fontSize)) break;
      if (!alignedWith(g.cells, spans, g.fontSize)) break;
      g.cells.forEach((c, k) => {
        const span = spans[k] as [number, number];
        span[0] = Math.min(span[0], c.x0);
        span[1] = Math.max(span[1], c.x1);
      });
      j++;
    }
    if (j - i >= MIN_TABLE_LINES) {
      const rows = groups.slice(i, j);
      regions.push({
        start: first.start,
        end: (rows[rows.length - 1] as RowGroup).end,
        rows: rows.map((g) => g.cells.map((c) => c.text)),
      });
      i = j;
    } else {
      i++;
    }
  }
  return regions;
}

/** Line index ranges [start, end) of table regions on one page. */
export function findTables(lines: readonly Line[]): Array<[number, number]> {
  return findTableRegions(lines).map((r) => [r.start, r.end]);
}

/**
 * Typical baseline step (in font sizes) between consecutive lines of the same size: the 25th
 * percentile, because ordinary line steps outnumber paragraph gaps in any real text, while a
 * median of a short page can land on a paragraph gap.
 */
function typicalLineStep(pages: readonly PageLines[], tableLines: ReadonlySet<Line>): number {
  const steps: number[] = [];
  for (const p of pages) {
    for (let i = 1; i < p.lines.length; i++) {
      const a = p.lines[i - 1] as Line;
      const b = p.lines[i] as Line;
      // Table lines are not prose: interleaved cells would make the step look tiny.
      if (tableLines.has(a) || tableLines.has(b)) continue;
      const step = a.y - b.y;
      if (a.fontSize === b.fontSize && step > 0 && step < 3 * a.fontSize)
        steps.push(step / a.fontSize);
    }
  }
  if (steps.length === 0) return 1.3;
  steps.sort((x, y) => x - y);
  return steps[Math.floor(steps.length / 4)] ?? 1.3;
}

/** Joins wrapped lines, removing end-of-line hyphenation ("infor-" + "mation"). */
export function joinLines(texts: readonly string[]): string {
  let out = '';
  for (const raw of texts) {
    const t = raw.trim();
    if (!t) continue;
    if (!out) out = t;
    else if (/\p{L}-$/u.test(out) && /^\p{Ll}/u.test(t)) out = out.slice(0, -1) + t;
    else out += ` ${t}`;
  }
  return out;
}

export function buildElements(textPages: readonly PageLines[]): Element[] {
  const body = bodyFontSize(textPages);
  const tableLines = new Set(
    textPages.flatMap((p) => findTables(p.lines).flatMap(([s, e]) => p.lines.slice(s, e))),
  );
  const step = typicalLineStep(textPages, tableLines);
  const paragraphGapEm = Math.max(step * 1.3, step + 0.25);

  // Heading levels: distinct heading sizes, largest first.
  const headingSizes = new Set<number>();
  for (const p of textPages) {
    for (const l of p.lines)
      if (!tableLines.has(l) && isHeadingCandidate(l, body)) headingSizes.add(l.fontSize);
  }
  const levels = [...headingSizes].sort((a, b) => b - a);

  const elements: Element[] = [];
  for (const p of textPages) {
    const tableAt = new Map(findTableRegions(p.lines).map((r) => [r.start, r]));
    let para: Line[] = [];
    const flush = (): void => {
      if (para.length === 0) return;
      const text = joinLines(para.map((l) => l.text));
      if (text) elements.push({ type: 'paragraph', text, page: p.page });
      para = [];
    };

    for (let i = 0; i < p.lines.length; i++) {
      const line = p.lines[i] as Line;
      const table = tableAt.get(i);
      if (table) {
        flush();
        const rows = table.rows.map((cells) => ({ text: cells.join(' | '), page: p.page }));
        const [header, ...rest] = rows;
        if (header) elements.push({ type: 'table', page: p.page, header, rows: rest });
        i = table.end - 1;
        continue;
      }

      if (isHeadingCandidate(line, body)) {
        flush();
        // A heading wrapped over several lines of the same size is one heading.
        const parts = [line.text];
        while (i + 1 < p.lines.length && !tableAt.has(i + 1)) {
          const next = p.lines[i + 1] as Line;
          const prev = p.lines[i] as Line;
          if (next.fontSize !== line.fontSize || !isHeadingCandidate(next, body)) break;
          if (prev.y - next.y > 1.6 * line.fontSize) break;
          parts.push(next.text);
          i++;
        }
        elements.push({
          type: 'heading',
          level: Math.max(0, levels.indexOf(line.fontSize)),
          text: joinLines(parts).slice(0, MAX_HEADING_CHARS),
          page: p.page,
        });
        continue;
      }

      const prev = para[para.length - 1];
      if (prev) {
        const em = Math.max(prev.fontSize, line.fontSize);
        const sizeChange = Math.abs(prev.fontSize - line.fontSize) > 0.15 * em;
        const bigGap = prev.y - line.y > paragraphGapEm * em;
        if (sizeChange || bigGap || LIST_MARKER.test(line.text)) flush();
      }
      para.push(line);
    }
    flush();
  }
  return elements;
}
