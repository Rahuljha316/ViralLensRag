// M5: the SSE client. Only a schema-valid `answer` event ever resolves a question; progress
// carries stage names only; errors and interrupted streams never yield partial answers.
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../src/lib/api';
import { STREAM_INTERRUPTED_MESSAGE, SseParser, askQuestion } from '../src/lib/ask';
import { CONV_ID, askResponse, controlledStream, jsonResponse } from './fixtures';

describe('SseParser', () => {
  it('parses events split across arbitrary chunks, ignoring comments; CRLF and multi-line data', () => {
    const p = new SseParser();
    const text =
      ': keep-alive\n\nevent: progress\ndata: {"stage":"searching"}\n\r\nevent: x\ndata: a\ndata: b\n\n';
    const events = [];
    for (const ch of text) events.push(...p.push(ch));
    expect(events).toEqual([
      { event: 'progress', data: '{"stage":"searching"}' },
      { event: 'x', data: 'a\nb' },
    ]);
  });
});

describe('askQuestion', () => {
  it('posts with Accept: text/event-stream, reports stages, resolves with the checked answer', async () => {
    const s = controlledStream();
    const fetchMock = vi.fn().mockResolvedValue(s.response);
    vi.stubGlobal('fetch', fetchMock);
    const stages: string[] = [];
    const done = askQuestion({
      conversationId: CONV_ID,
      question: 'How long?',
      onProgress: (st) => stages.push(st),
    });
    s.event('progress', { stage: 'searching' });
    // A progress event with extra fields: only the stage is used.
    s.event('progress', { stage: 'checking', text: 'DRAFT-TEXT-NOT-CHECKED' });
    s.event('progress', { stage: 'not-a-stage' });
    const body = askResponse('How long?');
    // The answer event split mid-JSON.
    const raw = `event: answer\ndata: ${JSON.stringify(body)}\n\n`;
    s.push(raw.slice(0, 40));
    s.push(raw.slice(40));
    s.end();
    await expect(done).resolves.toEqual(body);
    expect(stages).toEqual(['searching', 'checking']);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/conversations/${CONV_ID}/messages`);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('accept')).toBe('text/event-stream');
    expect(init.body).toBe(JSON.stringify({ question: 'How long?' }));
  });

  it('an error event rejects with the server’s fixed message', async () => {
    const s = controlledStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(s.response));
    const done = askQuestion({ conversationId: null, question: 'q' });
    s.event('progress', { stage: 'generating' });
    s.event('error', {
      error: { code: 'provider_unavailable', message: 'The answering service is unavailable.' },
    });
    s.end();
    const err = await done.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err).toMatchObject({
      code: 'provider_unavailable',
      message: 'The answering service is unavailable.',
    });
  });

  it('a stream that ends or breaks before the answer is an interruption, never an answer', async () => {
    for (const finish of ['end', 'fail'] as const) {
      const s = controlledStream();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(s.response));
      const done = askQuestion({ conversationId: null, question: 'q' });
      s.event('progress', { stage: 'checking' });
      s[finish]();
      await expect(done).rejects.toMatchObject({ message: STREAM_INTERRUPTED_MESSAGE });
    }
  });

  it('an answer event that fails the schema is rejected, not shown', async () => {
    const s = controlledStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(s.response));
    const done = askQuestion({ conversationId: null, question: 'q' });
    s.event('answer', { answer: { content: 'Unchecked text' } });
    s.end();
    await expect(done).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('JSON errors before streaming (404, 429, 503) carry the API message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(429, {
          error: { code: 'rate_limited', message: 'Too many questions. Please try again later.' },
        }),
      ),
    );
    await expect(askQuestion({ conversationId: null, question: 'q' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      message: 'Too many questions. Please try again later.',
    });
  });

  it('a network failure is reported as such', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(askQuestion({ conversationId: null, question: 'q' })).rejects.toMatchObject({
      code: 'network_error',
    });
  });
});
