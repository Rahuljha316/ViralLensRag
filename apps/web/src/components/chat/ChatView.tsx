'use client';

import {
  ASK_STAGE_LABELS,
  conversationSchema,
  type AskStage,
  type Conversation,
} from '@app/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useRef,
  useState,
  type SubmitEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ApiRequestError, apiFetch, errorMessage } from '../../lib/api';
import { askQuestion } from '../../lib/ask';
import { MessageView } from './MessageView';

/** The API's configured question limit (MAX_QUESTION_CHARS default). */
export const QUESTION_MAX_CHARS = 2000;

interface Pending {
  question: string;
  /** Last stage reported by the server; null until the first event. */
  stage: AskStage | null;
  error: string | null;
}

export const conversationKey = (id: string) => ['conversation', id] as const;

function ProgressStatus({ stage }: { stage: AskStage | null }): ReactNode {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-start gap-3 rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600"
    >
      <span
        aria-hidden="true"
        className="mt-1 inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-sky-600 border-t-transparent"
      />
      <div>
        <p>{stage ? ASK_STAGE_LABELS[stage] : 'Sending your question…'}</p>
        <p className="mt-1 text-xs text-slate-400">
          The answer appears once every statement has been checked against your documents.
        </p>
      </div>
    </div>
  );
}

export function ChatView({
  conversationId: routeId,
}: {
  conversationId: string | null;
}): ReactNode {
  const queryClient = useQueryClient();
  // A conversation created on this page is shown at once, before the URL changes to it.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const conversationId = routeId ?? createdId;
  const router = useRouter();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const conversation = useQuery({
    queryKey: conversationKey(conversationId ?? 'new'),
    queryFn: ({ signal }) =>
      apiFetch(
        `/api/conversations/${encodeURIComponent(conversationId ?? '')}`,
        conversationSchema,
        {
          signal,
        },
      ),
    enabled: conversationId !== null,
  });

  // Leaving the page abandons a question in progress; the server then saves nothing.
  useEffect(() => () => abortRef.current?.abort(), []);

  const messages = conversation.data?.messages ?? [];
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, pending?.stage, pending?.error]);

  const busy = pending !== null && pending.error === null;

  async function send(question: string): Promise<void> {
    const text = question.trim();
    if (!text || busy) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setPending({ question: text, stage: null, error: null });
    setDraft('');
    try {
      const saved = await askQuestion({
        conversationId,
        question: text,
        signal: controller.signal,
        onProgress: (stage) => {
          setPending((p) => (p ? { ...p, stage } : p));
        },
      });
      queryClient.setQueryData<Conversation>(conversationKey(saved.conversation.id), (old) => ({
        ...saved.conversation,
        messages: [...(old?.messages ?? []), saved.question, saved.answer],
      }));
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      setPending(null);
      if (conversationId === null) {
        setCreatedId(saved.conversation.id);
        router.replace(`/chat/${saved.conversation.id}`);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiRequestError && err.code === 'unauthenticated') {
        router.replace('/login');
        return;
      }
      // An interrupted stream may still have been saved: reload the conversation to find out.
      if (conversationId !== null) {
        void queryClient.invalidateQueries({ queryKey: conversationKey(conversationId) });
      }
      setPending({ question: text, stage: null, error: errorMessage(err) });
      setDraft(text);
    }
  }

  function onSubmit(e: SubmitEvent<HTMLFormElement>): void {
    e.preventDefault();
    void send(draft);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(draft);
    }
  }

  let body: ReactNode;
  if (conversationId !== null && conversation.isPending) {
    body = (
      <p role="status" className="text-sm text-slate-500">
        Loading conversation…
      </p>
    );
  } else if (conversationId !== null && conversation.isError && !conversation.data) {
    // A failed background refresh keeps showing the messages already loaded.
    const notFound =
      conversation.error instanceof ApiRequestError && conversation.error.status === 404;
    body = (
      <div
        role="alert"
        className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
      >
        <p>{notFound ? 'This conversation does not exist.' : errorMessage(conversation.error)}</p>
        {!notFound && (
          <button
            type="button"
            className="mt-2 rounded border border-rose-300 px-2 py-1 text-xs hover:bg-rose-100"
            onClick={() => void conversation.refetch()}
          >
            Try again
          </button>
        )}
      </div>
    );
  } else {
    body = (
      <>
        {messages.length === 0 && pending === null && (
          <div className="py-12 text-center text-slate-500">
            <p className="text-lg font-medium text-slate-700">Ask about your documents</p>
            <p className="mt-1 text-sm">
              Answers come only from your uploaded PDFs, with a source for every statement.
            </p>
          </div>
        )}
        <ol className="space-y-4">
          {messages.map((m) => (
            <li key={m.id}>
              <MessageView message={m} />
            </li>
          ))}
          {pending && (
            <li className="space-y-4">
              <div className="flex justify-end">
                <div
                  className={`max-w-[85%] rounded-2xl rounded-br-sm px-4 py-2 whitespace-pre-wrap text-white ${pending.error ? 'bg-slate-400' : 'bg-sky-600'}`}
                >
                  {pending.question}
                </div>
              </div>
              {pending.error === null ? (
                <ProgressStatus stage={pending.stage} />
              ) : (
                <div
                  role="alert"
                  className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
                >
                  <p>{pending.error}</p>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      className="rounded border border-rose-300 px-2 py-1 text-xs hover:bg-rose-100"
                      onClick={() => void send(pending.question)}
                    >
                      Try again
                    </button>
                    <button
                      type="button"
                      className="rounded px-2 py-1 text-xs hover:bg-rose-100"
                      onClick={() => {
                        setPending(null);
                      }}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}
            </li>
          )}
        </ol>
      </>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto max-w-3xl">
          {body}
          <div ref={endRef} />
        </div>
      </div>
      <form onSubmit={onSubmit} className="border-t border-slate-200 bg-white px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <label htmlFor="question" className="sr-only">
            Your question
          </label>
          <textarea
            id="question"
            rows={2}
            maxLength={QUESTION_MAX_CHARS}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
            }}
            onKeyDown={onKeyDown}
            placeholder="Ask a question about your documents…"
            disabled={conversationId !== null && !conversation.isSuccess}
            className="min-h-[3rem] flex-1 resize-y rounded-md border border-slate-300 px-3 py-2 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={busy || draft.trim().length === 0}
            className="rounded-md bg-sky-600 px-4 py-2 font-medium text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {busy ? 'Answering…' : 'Ask'}
          </button>
        </div>
      </form>
    </div>
  );
}
