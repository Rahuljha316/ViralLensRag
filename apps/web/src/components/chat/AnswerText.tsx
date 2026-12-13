'use client';

import type { Citation } from '@app/shared';
import type { Parent, PhrasingContent, Root, Text } from 'mdast';
import type { ComponentProps, ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { citationAnchorId, citationLabel } from './citationFormat';

/**
 * Renders answer text as Markdown with every security-relevant feature off (PLAN.md §14): raw HTML
 * is skipped, links are rendered as plain text and images are dropped. The answer is model output
 * derived from untrusted documents, so it must never be able to navigate, load or run anything.
 *
 * `[n]` citation markers become links to source n in the list below the answer, but only for
 * n in 1..citations.length; any other bracketed number stays text.
 */

const MARKER = /\[(\d+)\]/g;

interface CitationNode {
  type: 'citationRef';
  data: { hName: 'sup'; hProperties: { dataCite: string }; hChildren: [] };
}

function splitText(node: Text, max: number): (Text | CitationNode)[] {
  const out: (Text | CitationNode)[] = [];
  let last = 0;
  for (const m of node.value.matchAll(MARKER)) {
    const n = Number(m[1]);
    if (n < 1 || n > max) continue;
    if (m.index > last) out.push({ type: 'text', value: node.value.slice(last, m.index) });
    out.push({
      type: 'citationRef',
      data: { hName: 'sup', hProperties: { dataCite: String(n) }, hChildren: [] },
    });
    last = m.index + m[0].length;
  }
  if (out.length === 0) return [node];
  if (last < node.value.length) out.push({ type: 'text', value: node.value.slice(last) });
  return out;
}

/** remark plugin: `[n]` in text (not in code) becomes a citation reference node. */
export function remarkCitationMarkers(max: number) {
  return () =>
    (tree: Root): void => {
      const walk = (parent: Parent): void => {
        const next: Parent['children'] = [];
        for (const child of parent.children) {
          if (child.type === 'text') {
            next.push(...(splitText(child, max) as unknown as PhrasingContent[]));
          } else {
            // Code (`inlineCode`, `code`) has a value, not children: markers there stay text.
            if ('children' in child) walk(child);
            next.push(child);
          }
        }
        parent.children = next;
      };
      walk(tree);
    };
}

function PlainLink({ children }: ComponentProps<'a'>): ReactNode {
  // Links in model output are shown as text: no href, nothing to click.
  return <span>{children}</span>;
}

export function AnswerText({
  content,
  citations,
  messageId,
}: {
  content: string;
  citations: readonly Citation[];
  messageId: string;
}): ReactNode {
  const components: Components = {
    a: PlainLink,
    img: () => null,
    sup: ({ node, children }) => {
      const cite = node?.properties.dataCite;
      const n = typeof cite === 'string' ? Number(cite) : NaN;
      const c = citations[n - 1];
      if (!c) return <sup>{children}</sup>;
      return (
        <sup>
          <a
            href={`#${citationAnchorId(messageId, n)}`}
            className="mx-0.5 rounded px-1 text-xs font-semibold text-sky-700 no-underline hover:bg-sky-100"
            aria-label={`Source ${n}: ${citationLabel(c)}`}
            title={citationLabel(c)}
          >
            [{n}]
          </a>
        </sup>
      );
    },
  };
  return (
    <div className="answer-text space-y-2 leading-relaxed">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm, remarkCitationMarkers(citations.length)]}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  );
}
