// M6: replacing and deleting documents from the documents page; redacted questions in chat.
import type { DocumentListResponse, DocumentSummary } from '@app/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeQueryClient } from '../src/app/providers';
import { UserMessageView } from '../src/components/chat/MessageView';
import { dataUseNotice } from '../src/components/DataUseNotice';
import { DocumentsView } from '../src/components/documents/DocumentsView';
import { jsonResponse, message } from './fixtures';

const DOC_ID = '66666666-6666-4666-8666-666666666666';

const version = {
  id: '77777777-7777-4777-8777-777777777777',
  versionNo: 1,
  filename: 'handbook.pdf',
  sizeBytes: 2048,
  pageCount: 3,
  status: 'ready' as const,
  errorCode: null,
  skippedPages: [],
  createdAt: '2026-12-13T10:00:00.000Z',
  updatedAt: '2026-12-13T10:00:00.000Z',
};
const doc: DocumentSummary = {
  id: DOC_ID,
  title: 'Handbook',
  createdAt: '2026-12-13T10:00:00.000Z',
  currentVersion: version,
  latestVersion: version,
};
const list = (documents: DocumentSummary[]): DocumentListResponse => ({
  documents,
  usage: {
    documentCount: documents.length,
    maxDocuments: 50,
    storageBytes: 2048 * documents.length,
    maxStorageBytes: 500 * 1024 * 1024,
  },
});

function renderDocuments() {
  const client = makeQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  return render(
    <QueryClientProvider client={client}>
      <DocumentsView />
    </QueryClientProvider>,
  );
}

describe('deleting a document', () => {
  it('asks for confirmation, sends DELETE, then shows the refreshed list', async () => {
    let deleted = false;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deleted = true;
        return Promise.resolve(jsonResponse(200, { redactedAnswers: 2, redactedQuestions: 0 }));
      }
      return Promise.resolve(jsonResponse(200, list(deleted ? [] : [doc])));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderDocuments();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    // Nothing is deleted until the user confirms.
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    const confirm = screen.getByRole('group', { name: 'Confirm deletion' });
    expect(confirm.textContent).toContain('Answers that cited it will be withdrawn.');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete permanently' }));

    await screen.findByText('No documents yet. Upload a PDF to start asking questions.');
    const del = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(del?.[0]).toBe(`/api/documents/${DOC_ID}`);
  });

  it('cancel keeps the document; a failed deletion shows the API message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve(
          init?.method === 'DELETE'
            ? jsonResponse(404, { error: { code: 'not_found', message: 'Not found.' } })
            : jsonResponse(200, list([doc])),
        ),
      ),
    );
    renderDocuments();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Confirm deletion' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Not found.');
    expect(screen.getByText('Handbook')).toBeTruthy();
  });
});

describe('uploading a document', () => {
  it('clicking Upload with no file chosen says so and sends nothing', async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(jsonResponse(200, list([]))),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderDocuments();
    await screen.findByText('No documents yet. Upload a PDF to start asking questions.');
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Choose a PDF file first.');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
});

describe('replacing a document', () => {
  it('uploads the chosen file as a new version of that document', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(201, {
            document: doc,
            version: { ...version, id: '88888888-8888-4888-8888-888888888888', versionNo: 2 },
          }),
        );
      }
      return Promise.resolve(jsonResponse(200, list([doc])));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderDocuments();
    const input = await screen.findByLabelText('New version of Handbook');
    const file = new File(['%PDF-1.7'], 'handbook-v2.pdf', { type: 'application/pdf' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true);
    });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[0]).toBe(`/api/documents/${DOC_ID}/versions`);
    expect((post?.[1]?.body as FormData).get('file')).toBeInstanceOf(File);
  });
});

describe('redacted questions', () => {
  it('show only the notice that replaced them', () => {
    render(
      <UserMessageView
        message={message({
          role: 'user',
          outcome: null,
          citations: [],
          redactionReason: 'source_deleted',
          content:
            'This question quoted text from a document that has since been deleted, so it was removed.',
        })}
      />,
    );
    const p = screen.getByText(/This question quoted text/);
    expect(p.getAttribute('data-redacted')).toBe('question');
  });
});

describe('third-party processing disclosure (M8, provider selection)', () => {
  function stubWithProviders(providers: unknown, status = 200) {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          url === '/api/meta/providers'
            ? jsonResponse(status, providers)
            : jsonResponse(200, list([doc])),
        ),
      ),
    );
  }

  it('names Voyage and the configured LLM next to the upload control (Gemini, OpenAI fallback)', async () => {
    stubWithProviders({ embeddings: 'voyage', llm: 'gemini', llmFallback: 'openai' });
    renderDocuments();
    await screen.findByText('Handbook');
    const notice = await screen.findByText(/Google’s Gemini API \(to generate and check answers\)/);
    expect(notice.textContent).toBe(
      dataUseNotice({ embeddings: 'voyage', llm: 'gemini', llmFallback: 'openai' }),
    );
    expect(notice.textContent).toContain('text from your documents is sent to Voyage AI');
    expect(notice.textContent).toContain('and to OpenAI only if Gemini is unavailable');
  });

  it('Claude without a fallback: names only Anthropic, never another LLM provider', async () => {
    stubWithProviders({ embeddings: 'voyage', llm: 'anthropic', llmFallback: null });
    renderDocuments();
    const notice = await screen.findByText(
      /Anthropic’s Claude API \(to generate and check answers\)/,
    );
    expect(notice.textContent).not.toMatch(/Gemini|OpenAI|only if/);
  });

  it('while the providers are unknown (or cannot be loaded) it names every possible provider', async () => {
    stubWithProviders({ error: { code: 'not_found', message: 'Not found.' } }, 404);
    renderDocuments();
    await screen.findByText('Handbook');
    const notice = screen.getByText(/text from your documents is sent to Voyage AI/);
    expect(notice.textContent).toBe(dataUseNotice(null));
    expect(notice.textContent).toContain(
      'the AI provider this site is configured with (Google’s Gemini API, OpenAI’s API or Anthropic’s Claude API)',
    );
  });
});

describe('dataUseNotice text', () => {
  it('matches the README for the default configuration (Gemini, no fallback)', () => {
    expect(dataUseNotice({ embeddings: 'voyage', llm: 'gemini', llmFallback: null })).toBe(
      'To search and answer questions, text from your documents is sent to Voyage AI (to index it) and to Google’s Gemini API (to generate and check answers). This includes document passages, your questions and recent conversation. Whole files and passwords are never sent.',
    );
  });

  it('names a fallback only when one is configured', () => {
    expect(
      dataUseNotice({ embeddings: 'voyage', llm: 'openai', llmFallback: 'anthropic' }),
    ).toContain(
      'OpenAI’s API (to generate and check answers), and to Claude only if OpenAI is unavailable.',
    );
  });
});
