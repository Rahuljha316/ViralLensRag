import type { Citation } from '@app/shared';

export function pagesLabel(start: number, end: number): string {
  return start === end ? `page ${start}` : `pages ${start}–${end}`;
}

/** "Employee Handbook · version 2 · pages 4–5". */
export function citationLabel(
  c: Pick<Citation, 'documentTitle' | 'versionNo' | 'pageStart' | 'pageEnd'>,
): string {
  return `${c.documentTitle} · version ${c.versionNo} · ${pagesLabel(c.pageStart, c.pageEnd)}`;
}

export function citationAnchorId(messageId: string, ordinal: number): string {
  return `source-${messageId}-${ordinal}`;
}
