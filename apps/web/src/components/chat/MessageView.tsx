import { removedClaimsNotice, type Message } from '@app/shared';
import type { ReactNode } from 'react';
import { AnswerText } from './AnswerText';
import { CitationList } from './CitationList';

/**
 * One message, displayed by outcome (PLAN.md §12 table):
 * - answered: the answer with [n] markers and its sources;
 * - partial: labelled; the supported claims, "Not found in your documents:" and the removal notice;
 * - conflict: labelled; each side cited;
 * - not_found: the fixed message, what was asked, and a note if a draft was discarded;
 * - error: the fixed message;
 * - redacted: why the answer was withdrawn; the question stays above.
 *
 * A question is shown as asked, unless it quoted text from a deleted document (or text a
 * replacement removed): then only the notice that replaced it is shown (M6).
 */
export function UserMessageView({ message }: { message: Message }): ReactNode {
  if (message.redactionReason !== null) {
    return (
      <div className="flex justify-end">
        <p
          data-redacted="question"
          className="max-w-[85%] rounded-2xl rounded-br-sm border border-slate-300 bg-slate-100 px-4 py-2 text-sm text-slate-600 italic"
        >
          {message.content}
        </p>
      </div>
    );
  }
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-sky-600 px-4 py-2 whitespace-pre-wrap text-white">
        {message.content}
      </div>
    </div>
  );
}

function Badge({ tone, children }: { tone: 'amber' | 'violet' | 'slate'; children: ReactNode }) {
  const tones = {
    amber: 'bg-amber-100 text-amber-900',
    violet: 'bg-violet-100 text-violet-900',
    slate: 'bg-slate-200 text-slate-800',
  };
  return (
    <span className={`mb-2 inline-block rounded px-2 py-0.5 text-xs font-semibold ${tones[tone]}`}>
      {children}
    </span>
  );
}

function MissingList({ items, heading }: { items: readonly string[]; heading: string }) {
  if (items.length === 0) return null;
  return (
    <div className="mt-3 text-sm">
      <p className="font-medium text-slate-700">{heading}</p>
      <ul className="mt-1 list-disc pl-5 text-slate-600">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export function AssistantMessageView({ message }: { message: Message }): ReactNode {
  const { outcome } = message;
  const shell = (children: ReactNode, extra = '') => (
    <article
      aria-label="Answer"
      data-outcome={outcome ?? undefined}
      className={`max-w-[95%] rounded-2xl rounded-bl-sm border px-4 py-3 ${extra}`}
    >
      {children}
    </article>
  );

  if (outcome === 'redacted') {
    return shell(
      <>
        <Badge tone="slate">
          {message.redactionReason === 'source_deleted' ? 'Source deleted' : 'Source replaced'}
        </Badge>
        <p className="text-slate-700">{message.content}</p>
      </>,
      'border-slate-300 bg-slate-100',
    );
  }
  if (outcome === 'error') {
    return shell(<p className="text-rose-800">{message.content}</p>, 'border-rose-200 bg-rose-50');
  }
  if (outcome === 'not_found') {
    return shell(
      <>
        <p className="whitespace-pre-line text-slate-800">{message.content}</p>
        <MissingList items={message.missingInfo} heading="Not found in your documents:" />
        {message.removedClaimsCount > 0 && (
          <p className="mt-2 text-xs text-slate-500">
            A draft answer was discarded because automated support checking could not confirm it
            against your documents.
          </p>
        )}
      </>,
      'border-slate-200 bg-white',
    );
  }

  return shell(
    <>
      {outcome === 'partial' && <Badge tone="amber">Partial answer</Badge>}
      {outcome === 'conflict' && <Badge tone="violet">Your documents disagree</Badge>}
      <AnswerText content={message.content} citations={message.citations} messageId={message.id} />
      {outcome === 'partial' && (
        <MissingList items={message.missingInfo} heading="Not found in your documents:" />
      )}
      {message.removedClaimsCount > 0 && (
        <p role="note" className="mt-3 rounded bg-amber-50 px-2 py-1 text-xs text-amber-900">
          {removedClaimsNotice(message.removedClaimsCount)}
        </p>
      )}
      <CitationList citations={message.citations} messageId={message.id} />
    </>,
    'border-slate-200 bg-white',
  );
}

export function MessageView({ message }: { message: Message }): ReactNode {
  return message.role === 'user' ? (
    <UserMessageView message={message} />
  ) : (
    <AssistantMessageView message={message} />
  );
}
