import type { AnswerSegment } from '../../providers/llm/types.js';
import type { ContextPassage } from '../retrieval/context.js';
import { citationKey, mapCitation, type MappedCitation } from './citations.js';

/**
 * Parses the model's reply (PLAN.md §12 step 6):
 *
 *   STATUS: ANSWERED | PARTIAL | NOT_FOUND | CONFLICT
 *   <answer>
 *   MISSING:
 *   - <item>
 *
 * The reply arrives as text segments, each with the citations for exactly that text. Accepted
 * citations are numbered in order of first use and an `[n]` marker is placed after the text
 * they support. Citations outside the answer text (on the STATUS or MISSING lines) are ignored.
 */
export type ModelStatus = 'answered' | 'partial' | 'not_found' | 'conflict';

export interface ParsedAnswer {
  status: ModelStatus;
  /** Answer text with [n] markers; empty for NOT_FOUND. */
  body: string;
  missing: string[];
  /** citations[i] is marker [i + 1]. */
  citations: MappedCitation[];
  /** Citations the model returned that failed validation. */
  invalidCitations: number;
}

const STATUS_LINE =
  /^\s*\**STATUS:?\**[ \t]*\**(ANSWERED|PARTIAL|NOT_FOUND|CONFLICT)\**[ \t]*(?:\r?\n|$)/;
const MISSING_LINE = /(^|\n)[ \t]*\**MISSING:?\**[ \t]*([^\n]*)/g;
const NOTHING = /^(none|n\/a|nothing|-|—)\.?$/i;
export const MAX_MISSING_ITEMS = 20;
const MAX_MISSING_CHARS = 500;

function parseMissing(firstLine: string, rest: string): string[] {
  const items: string[] = [];
  for (const line of [firstLine, ...rest.split('\n')]) {
    const item = line
      .trim()
      .replace(/^[-*•]\s*/, '')
      .trim();
    if (!item || NOTHING.test(item)) continue;
    items.push(Array.from(item).slice(0, MAX_MISSING_CHARS).join(''));
    if (items.length === MAX_MISSING_ITEMS) break;
  }
  return items;
}

/** Returns null when the reply does not follow the format. */
export function parseAnswer(
  segments: readonly AnswerSegment[],
  passages: readonly ContextPassage[],
): ParsedAnswer | null {
  const full = segments.map((s) => s.text).join('');
  const status = STATUS_LINE.exec(full);
  if (!status) return null;
  const bodyStart = status[0].length;

  let bodyEnd = full.length;
  let missing: string[] = [];
  let last: RegExpExecArray | null = null;
  for (const m of full.matchAll(MISSING_LINE)) {
    if (m.index + (m[1]?.length ?? 0) >= bodyStart) last = m;
  }
  if (last) {
    bodyEnd = last.index + (last[1]?.length ?? 0);
    missing = parseMissing(last[2] ?? '', full.slice(last.index + last[0].length));
  }

  // Map citations and decide where each marker goes.
  const citations: MappedCitation[] = [];
  const ordinals = new Map<string, number>();
  const inserts = new Map<number, number[]>();
  let invalid = 0;
  let offset = 0;
  for (const seg of segments) {
    const segStart = offset;
    const segEnd = offset + seg.text.length;
    offset = segEnd;
    if (seg.citations.length === 0) continue;
    // Only segments that put visible text into the answer body carry citations.
    const inBody = full.slice(Math.max(segStart, bodyStart), Math.min(segEnd, bodyEnd));
    if (inBody.trim().length === 0) continue;
    // After the segment's last non-space character, clipped to the body.
    let pos = Math.min(segEnd, bodyEnd);
    while (pos > Math.max(segStart, bodyStart) && /\s/.test(full[pos - 1] ?? '')) pos--;
    for (const raw of seg.citations) {
      const mapped = mapCitation(raw, passages);
      if (!mapped) {
        invalid++;
        continue;
      }
      const key = citationKey(mapped);
      let n = ordinals.get(key);
      if (n === undefined) {
        citations.push(mapped);
        n = citations.length;
        ordinals.set(key, n);
      }
      const list = inserts.get(pos) ?? [];
      if (!list.includes(n)) list.push(n);
      inserts.set(pos, list);
    }
  }

  let body = '';
  let cursor = bodyStart;
  for (const pos of [...inserts.keys()].sort((a, b) => a - b)) {
    body += full.slice(cursor, pos) + ' ' + (inserts.get(pos) ?? []).map((n) => `[${n}]`).join('');
    cursor = pos;
  }
  body += full.slice(cursor, bodyEnd);

  const name = status[1] as 'ANSWERED' | 'PARTIAL' | 'NOT_FOUND' | 'CONFLICT';
  const modelStatus = name.toLowerCase() as ModelStatus;
  if (modelStatus === 'not_found') {
    return { status: modelStatus, body: '', missing, citations: [], invalidCitations: invalid };
  }
  return {
    status: modelStatus,
    body: body.trim(),
    missing,
    citations,
    invalidCitations: invalid,
  };
}
