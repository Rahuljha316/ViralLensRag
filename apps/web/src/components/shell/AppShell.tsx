'use client';

import { authResponseSchema, conversationListResponseSchema } from '@app/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { ApiRequestError, apiFetch, errorMessage } from '../../lib/api';

/**
 * Signed-in layout: the conversation list beside the page. Without a session the user is sent to
 * the login page; nothing of the app renders until the session is confirmed.
 */
export function AppShell({ children }: { children: ReactNode }): ReactNode {
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();

  const me = useQuery({
    queryKey: ['me'],
    queryFn: ({ signal }) => apiFetch('/api/auth/me', authResponseSchema, { signal }),
  });
  const unauthenticated = me.error instanceof ApiRequestError && me.error.status === 401;
  useEffect(() => {
    if (unauthenticated) router.replace('/login');
  }, [unauthenticated, router]);

  const conversations = useQuery({
    queryKey: ['conversations'],
    queryFn: ({ signal }) =>
      apiFetch('/api/conversations', conversationListResponseSchema, { signal }),
    enabled: me.isSuccess,
  });

  async function logout(): Promise<void> {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } finally {
      queryClient.clear();
      router.replace('/login');
    }
  }

  if (me.isPending || unauthenticated) {
    return (
      <p role="status" className="p-6 text-sm text-slate-500">
        Loading…
      </p>
    );
  }
  if (me.isError) {
    return (
      <div role="alert" className="p-6 text-sm text-rose-800">
        <p>{errorMessage(me.error)}</p>
        <button type="button" className="mt-2 underline" onClick={() => void me.refetch()}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full">
      <aside className="flex w-64 shrink-0 flex-col border-r border-slate-200 bg-white">
        <div className="space-y-1 p-3">
          <Link
            href="/chat"
            className="block rounded-md bg-sky-600 px-3 py-2 text-center text-sm font-medium text-white hover:bg-sky-700"
          >
            New chat
          </Link>
          <Link
            href="/documents"
            aria-current={pathname === '/documents' ? 'page' : undefined}
            className="block rounded-md px-3 py-2 text-sm hover:bg-slate-100 aria-[current=page]:bg-slate-100 aria-[current=page]:font-medium"
          >
            Documents
          </Link>
        </div>
        <nav aria-label="Conversations" className="flex-1 overflow-y-auto px-3">
          <h2 className="px-3 pt-2 pb-1 text-xs font-semibold tracking-wide text-slate-500 uppercase">
            Conversations
          </h2>
          {conversations.isPending && <p className="px-3 text-sm text-slate-400">Loading…</p>}
          {conversations.isError && (
            <p role="alert" className="px-3 text-sm text-rose-700">
              {errorMessage(conversations.error)}
            </p>
          )}
          {conversations.data?.conversations.length === 0 && (
            <p className="px-3 text-sm text-slate-400">No conversations yet.</p>
          )}
          <ul className="space-y-0.5">
            {conversations.data?.conversations.map((c) => {
              const href = `/chat/${c.id}`;
              return (
                <li key={c.id}>
                  <Link
                    href={href}
                    aria-current={pathname === href ? 'page' : undefined}
                    className="block truncate rounded-md px-3 py-1.5 text-sm hover:bg-slate-100 aria-[current=page]:bg-slate-100 aria-[current=page]:font-medium"
                    title={c.title}
                  >
                    {c.title}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="border-t border-slate-200 p-3 text-sm">
          <p className="truncate text-slate-500" title={me.data.user.email}>
            {me.data.user.email}
          </p>
          <button
            type="button"
            onClick={() => void logout()}
            className="mt-1 text-sky-700 underline"
          >
            Sign out
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}
