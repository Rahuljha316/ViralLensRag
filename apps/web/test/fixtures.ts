import type { AskResponse, Citation, Message } from '@app/shared';

export const CONV_ID = '11111111-1111-4111-8111-111111111111';
const DOC_ID = '22222222-2222-4222-8222-222222222222';
const VER_ID = '33333333-3333-4333-8333-333333333333';
const CHUNK_ID = '44444444-4444-4444-8444-444444444444';
let seq = 0;

export function uuid(): string {
  seq++;
  return `55555555-5555-4555-8555-${String(seq).padStart(12, '0')}`;
}

export function citation(ordinal: number, extra: Partial<Citation> = {}): Citation {
  return {
    ordinal,
    documentId: DOC_ID,
    versionId: VER_ID,
    chunkId: CHUNK_ID,
    documentTitle: 'Employee Handbook',
    versionNo: 2,
    pageStart: 4,
    pageEnd: 4,
    quotedText: 'Refunds are processed within 30 days.',
    ...extra,
  };
}

export function message(extra: Partial<Message> = {}): Message {
  return {
    id: uuid(),
    role: 'assistant',
    content: 'Refunds are processed within 30 days. [1]',
    outcome: 'answered',
    redactionReason: null,
    missingInfo: [],
    removedClaimsCount: 0,
    citations: [citation(1)],
    createdAt: '2026-12-13T10:00:00.000Z',
    ...extra,
  };
}

export function askResponse(question: string, answer: Partial<Message> = {}): AskResponse {
  return {
    conversation: {
      id: CONV_ID,
      title: question,
      createdAt: '2026-12-13T10:00:00.000Z',
      updatedAt: '2026-12-13T10:00:00.000Z',
    },
    question: message({
      role: 'user',
      content: question,
      outcome: null,
      citations: [],
    }),
    answer: message(answer),
  };
}

/** A text/event-stream Response whose chunks the test pushes one at a time. */
export function controlledStream(): {
  response: Response;
  push: (chunk: string) => void;
  event: (name: string, data: unknown) => void;
  end: () => void;
  fail: () => void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const enc = new TextEncoder();
  const push = (chunk: string) => {
    controller.enqueue(enc.encode(chunk));
  };
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    }),
    push,
    event: (name, data) => {
      push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end: () => {
      controller.close();
    },
    fail: () => {
      controller.error(new TypeError('network error'));
    },
  };
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
