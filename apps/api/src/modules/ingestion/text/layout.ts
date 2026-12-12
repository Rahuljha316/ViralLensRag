import type { RawItem, RawPage, RawRun } from '../pdf/extract.js';

/**
 * Line reconstruction (PLAN.md §10 step 4): from pdfjs text items to lines of cells, using item
 * coordinates. Invisible text (rendering modes 3 and 7) and zero-size text are dropped here.
 */

export interface Cell {
  text: string;
  x0: number;
  x1: number;
}

export interface Line {
  page: number;
  /** Baseline, in the page's text frame (y grows upwards). */
  y: number;
  /** Dominant font size of the line (by characters). */
  fontSize: number;
  x0: number;
  x1: number;
  /** Runs of text separated by gaps wider than a cell gap. One cell for ordinary prose. */
  cells: Cell[];
  /** Cells joined by single spaces. */
  text: string;
}

export interface PageLines {
  page: number;
  width: number;
  height: number;
  lines: Line[];
  /** Characters dropped because they were invisible, too small or at an unsupported angle. */
  droppedChars: number;
}

/** Text smaller than this (in points) is treated as hidden. */
export const MIN_FONT_SIZE = 1;
/** A horizontal gap wider than this many font sizes separates two cells. */
export const CELL_GAP_EM = 1.25;
/** A gap wider than this many font sizes between items in one cell becomes a space. */
const SPACE_GAP_EM = 0.15;
/** Items whose baselines differ by at most this many font sizes share a line. */
const SAME_LINE_EM = 0.35;
/** Tolerance when bucketing text direction into 0/90/180/270 degrees. */
const ANGLE_TOLERANCE_RAD = (2 * Math.PI) / 180;

// C0/C1 controls except tab and newline; soft hyphens and zero-width characters are removed too.
// eslint-disable-next-line no-control-regex
const STRIP = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200d\u2060\ufeff]/g;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * NFKC (ligatures, full-width forms), lone surrogates replaced (PostgreSQL rejects them),
 * control characters (including NUL, which PostgreSQL text cannot hold) removed, all whitespace
 * as spaces.
 */
export function normalizeText(s: string): string {
  return s
    .replace(LONE_SURROGATE, '\ufffd')
    .normalize('NFKC')
    .replace(STRIP, '')
    .replace(/\s/g, ' ');
}

const isSpace = (ch: string): boolean => /\s/.test(ch);

/**
 * Marks each text item visible or not by aligning its characters with the operator-list runs,
 * which know the text rendering mode. Both come from the same glyphs in the same content-stream
 * order, so a forward greedy match over non-whitespace characters lines them up. An item is
 * invisible when most of its matched characters were drawn invisibly. Characters that cannot be
 * matched count as visible: a failed alignment keeps text rather than silently losing it.
 */
export function itemVisibility(
  items: readonly RawItem[],
  runs: readonly RawRun[] | null,
): boolean[] {
  if (!runs) return items.map(() => true);
  const chars: string[] = [];
  const flags: boolean[] = [];
  for (const [text, visible] of runs) {
    for (const ch of text) {
      if (isSpace(ch)) continue;
      chars.push(ch);
      flags.push(visible);
    }
  }
  const WINDOW = 256;
  let p = 0;
  return items.map(([str]) => {
    let visible = 0;
    let invisible = 0;
    for (const ch of str) {
      if (isSpace(ch)) continue;
      const limit = Math.min(chars.length, p + WINDOW);
      for (let k = p; k < limit; k++) {
        if (chars[k] === ch) {
          if (flags[k]) visible++;
          else invisible++;
          p = k + 1;
          break;
        }
      }
    }
    return invisible === 0 || visible >= invisible;
  });
}

interface Placed {
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
}

/** Direction of an item's text, snapped to a multiple of 90 degrees, or null if oblique. */
function snappedAngle(a: number, b: number): number | null {
  const angle = Math.atan2(b, a);
  for (const q of [0, Math.PI / 2, Math.PI, -Math.PI / 2, -Math.PI]) {
    if (Math.abs(angle - q) <= ANGLE_TOLERANCE_RAD) return q === -Math.PI ? Math.PI : q;
  }
  return null;
}

/**
 * Builds the lines of one page. Text drawn at 90/180/270 degrees is read in its own frame when
 * it is the page's dominant direction (landscape tables drawn rotated); text at any other angle,
 * and text not in the dominant direction, is dropped and counted.
 */
export function buildPageLines(page: RawPage): PageLines {
  const visibility = itemVisibility(page.items, page.runs);
  let droppedChars = 0;

  type Candidate = { item: RawItem; angle: number; chars: number };
  const candidates: Candidate[] = [];
  page.items.forEach((item, i) => {
    const [str, a, b, c, d, , , width] = item;
    const text = normalizeText(str);
    const chars = text.replace(/\s/g, '').length;
    if (chars === 0) return;
    const fontSize = Math.hypot(c, d);
    const angle = snappedAngle(a, b);
    if (!visibility[i] || fontSize < MIN_FONT_SIZE || !(width > 0) || angle === null) {
      droppedChars += chars;
      return;
    }
    candidates.push({ item, angle, chars });
  });

  // Dominant direction by characters.
  const weight = new Map<number, number>();
  for (const cand of candidates) weight.set(cand.angle, (weight.get(cand.angle) ?? 0) + cand.chars);
  let dominant = 0;
  let best = -1;
  for (const [angle, w] of weight) {
    if (w > best) {
      best = w;
      dominant = angle;
    }
  }

  const cos = Math.cos(dominant);
  const sin = Math.sin(dominant);
  const placed: Placed[] = [];
  for (const { item, angle, chars } of candidates) {
    if (angle !== dominant) {
      droppedChars += chars;
      continue;
    }
    const [str, , , c, d, e, f, width] = item;
    // Rotate the origin into the text's frame, where the text runs along +x.
    placed.push({
      text: normalizeText(str),
      x: e * cos + f * sin,
      y: -e * sin + f * cos,
      width,
      fontSize: Math.hypot(c, d),
    });
  }

  return {
    page: page.page,
    width: page.width,
    height: page.height,
    lines: groupLines(page.page, placed),
    droppedChars,
  };
}

function groupLines(page: number, items: Placed[]): Line[] {
  // Top to bottom, then left to right.
  const sorted = [...items].sort((p, q) => q.y - p.y || p.x - q.x);
  const groups: Placed[][] = [];
  let current: Placed[] = [];
  let baseline = 0;
  let size = 0;
  for (const it of sorted) {
    if (current.length && Math.abs(it.y - baseline) <= SAME_LINE_EM * Math.min(size, it.fontSize)) {
      current.push(it);
      continue;
    }
    if (current.length) groups.push(current);
    current = [it];
    baseline = it.y;
    size = it.fontSize;
  }
  if (current.length) groups.push(current);
  return groups.flatMap((g) => {
    const line = makeLine(page, g);
    return line ? [line] : [];
  });
}

function dominantSize(items: readonly Placed[]): number {
  const weights = new Map<number, number>();
  for (const it of items) {
    const key = Math.round(it.fontSize * 2) / 2;
    weights.set(key, (weights.get(key) ?? 0) + it.text.length);
  }
  let size = 0;
  let best = -1;
  for (const [k, w] of weights) {
    if (w > best || (w === best && k > size)) {
      best = w;
      size = k;
    }
  }
  return size;
}

function makeLine(page: number, group: Placed[]): Line | null {
  const items = [...group].sort((p, q) => p.x - q.x);
  const cells: Cell[] = [];
  let cell: Cell | null = null;
  let prev: Placed | null = null;
  for (const it of items) {
    const blank = it.text.trim().length === 0;
    if (blank) continue; // whitespace items only fill gaps; the gaps themselves decide spacing
    // Text drawn twice at (almost) the same place, as producers do for fake bold: keep one copy.
    if (prev && prev.text === it.text && Math.abs(prev.x - it.x) < 0.5 * it.fontSize) continue;
    const em = Math.max(it.fontSize, prev?.fontSize ?? 0);
    const gap = prev ? it.x - (prev.x + prev.width) : 0;
    if (!cell || gap > CELL_GAP_EM * em) {
      cell = { text: it.text.trim(), x0: it.x, x1: it.x + it.width };
      cells.push(cell);
    } else {
      const needsSpace =
        gap > SPACE_GAP_EM * em && !cell.text.endsWith(' ') && !it.text.startsWith(' ');
      cell.text = (cell.text + (needsSpace ? ' ' : '') + it.text).replace(/ {2,}/g, ' ');
      cell.x1 = Math.max(cell.x1, it.x + it.width);
    }
    prev = it;
  }
  for (const c of cells) c.text = c.text.trim();
  const kept = cells.filter((c) => c.text.length > 0);
  const first = kept[0];
  const last = kept[kept.length - 1];
  if (!first || !last) return null;
  return {
    page,
    y: items.reduce((s, it) => s + it.y, 0) / items.length,
    fontSize: dominantSize(items),
    x0: first.x0,
    x1: last.x1,
    cells: kept,
    text: kept.map((c) => c.text).join(' '),
  };
}
