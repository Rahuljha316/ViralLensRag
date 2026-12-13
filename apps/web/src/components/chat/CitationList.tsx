import type { Citation } from '@app/shared';
import type { ReactNode } from 'react';
import { citationAnchorId, pagesLabel } from './citationFormat';

/**
 * The sources of one answer: for each [n], the document title, version and pages, and the exact
 * sentences or table rows that were cited (stored at answer time, so they still show what the
 * answer relied on).
 */
export function CitationList({
  citations,
  messageId,
}: {
  citations: readonly Citation[];
  messageId: string;
}): ReactNode {
  if (citations.length === 0) return null;
  return (
    <section aria-label="Sources" className="mt-3 border-t border-slate-200 pt-3">
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">Sources</h3>
      <ol className="space-y-2">
        {citations.map((c) => (
          <li
            key={c.ordinal}
            id={citationAnchorId(messageId, c.ordinal)}
            className="rounded-md border border-slate-200 bg-slate-50 p-2 text-sm target:ring-2 target:ring-sky-400"
          >
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-semibold text-sky-700">[{c.ordinal}]</span>
              <span className="font-medium text-slate-800">{c.documentTitle}</span>
              <span className="text-slate-500">version {c.versionNo}</span>
              <span className="text-slate-500">{pagesLabel(c.pageStart, c.pageEnd)}</span>
            </div>
            <blockquote className="mt-1 border-l-2 border-slate-300 pl-2 whitespace-pre-line text-slate-700">
              {c.quotedText}
            </blockquote>
          </li>
        ))}
      </ol>
    </section>
  );
}
