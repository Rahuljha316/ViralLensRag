// M5: the chat page. Loading and error states; the streaming experience shows the question and
// stage progress, but no answer until the checked answer arrives; failures never leave a draft.
import type { Conversation } from '@app/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeQueryClient } from '../src/app/providers';
import { ChatView } from '../src/components/chat/ChatView';
import { CONV_ID, askResponse, controlledStream, jsonResponse, message } from './fixtures';

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push: vi.fn() }),
}));

beforeEach(() => {
  replace.mockReset();
});

function renderChat(conversationId: string | null) {
  const client = makeQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  return render(
    <QueryClientProvider client={client}>
      <ChatView conversationId={conversationId} />
    </QueryClientProvider>,
  );
}

const existing: Conversation = {
  id: CONV_ID,
  title: 'Refunds',
  createdAt: '2026-12-13T10:00:00.000Z',
  updatedAt: '2026-12-13T10:00:00.000Z',
  messages: [
    message({ role: 'user', content: 'Earlier question', outcome: null, citations: [] }),
    message({ content: 'Earlier answer about 30 days. [1]' }),
  ],
};

function ask(text: string) {
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}

describe('loading and error states', () => {
  it('shows loading, then the conversation with its citations', async () => {
    let resolve!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise<Response>((r) => (resolve = r))));
    renderChat(CONV_ID);
    expect(screen.getByRole('status').textContent).toBe('Loading conversation…');
    await act(async () => {
      resolve(jsonResponse(200, existing));
      await Promise.resolve();
    });
    expect(await screen.findByText('Earlier question')).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Source 1: Employee Handbook/ })).toBeTruthy();
  });

  it('a failed load shows an error with retry; a missing conversation says so', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(500, { error: { code: 'internal_error', message: 'Something went wrong.' } }),
      )
      .mockResolvedValueOnce(jsonResponse(200, existing));
    vi.stubGlobal('fetch', fetchMock);
    renderChat(CONV_ID);
    expect((await screen.findByRole('alert')).textContent).toContain('Something went wrong.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Earlier question')).toBeTruthy();
  });

  it('404: the conversation does not exist', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(404, { error: { code: 'not_found', message: 'Not found.' } }),
        ),
    );
    renderChat(CONV_ID);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'This conversation does not exist.',
    );
  });
});

describe('asking with progress', () => {
  it('shows the question and each stage, no answer until the checked answer arrives', async () => {
    const s = controlledStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(s.response));
    renderChat(null);
    ask('How long do refunds take?');

    expect(screen.getByText('How long do refunds take?')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Sending your question…');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Answering…' }).disabled).toBe(
      true,
    );

    await act(async () => {
      s.event('progress', { stage: 'searching' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole('status').textContent).toContain('Searching your documents…');
    await act(async () => {
      s.event('progress', { stage: 'checking', draft: 'UNCHECKED DRAFT ANSWER' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole('status').textContent).toContain(
      'Checking every statement against your documents…',
    );
    // Nothing that looks like an answer yet, and no draft text anywhere.
    expect(screen.queryByRole('article', { name: 'Answer' })).toBeNull();
    expect(document.body.textContent).not.toContain('UNCHECKED DRAFT');

    await act(async () => {
      s.event(
        'answer',
        askResponse('How long do refunds take?', {
          outcome: 'partial',
          removedClaimsCount: 1,
          content: 'Refunds are processed within 30 days. [1]',
        }),
      );
      s.end();
      await new Promise((r) => setTimeout(r, 0));
    });
    const answer = await screen.findByRole('article', { name: 'Answer' });
    expect(answer.getAttribute('data-outcome')).toBe('partial');
    expect(screen.getByText('Partial answer')).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Source 1:/ })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    // A new conversation moves to its own URL.
    expect(replace).toHaveBeenCalledWith(`/chat/${CONV_ID}`);
  });

  it('an error event shows the message with retry and keeps the question; no answer appears', async () => {
    const s = controlledStream();
    const retry = controlledStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(s.response)
      .mockResolvedValueOnce(retry.response);
    vi.stubGlobal('fetch', fetchMock);
    renderChat(null);
    ask('Unanswerable?');
    await act(async () => {
      s.event('progress', { stage: 'generating' });
      s.event('error', {
        error: {
          code: 'provider_unavailable',
          message:
            'The answering service is temporarily unavailable. Your question was not saved; please try again.',
        },
      });
      s.end();
      await new Promise((r) => setTimeout(r, 0));
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Your question was not saved');
    expect(screen.queryByRole('article', { name: 'Answer' })).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your question').value).toBe('Unanswerable?');

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an interrupted stream reports that the question may not have been saved', async () => {
    const s = controlledStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(s.response));
    renderChat(null);
    ask('Will this break?');
    await act(async () => {
      s.event('progress', { stage: 'checking' });
      s.end();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Your question may not have been saved',
    );
    expect(screen.queryByRole('article', { name: 'Answer' })).toBeNull();
  });

  it('a lost session sends the user to the login page', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(401, {
          error: { code: 'unauthenticated', message: 'Authentication required.' },
        }),
      ),
    );
    renderChat(null);
    ask('Hello?');
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/login');
    });
  });
});
