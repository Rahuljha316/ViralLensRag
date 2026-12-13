import {
  apiErrorSchema,
  askProgressEventSchema,
  askResponseSchema,
  type AskResponse,
  type AskStage,
} from '@app/shared';
import { ApiRequestError, NETWORK_ERROR_MESSAGE, errorFromResponse } from './api';

/**
 * Asking a question with progress over server-sent events (PLAN.md §12 step 9).
 *
 * The API streams stage names while it retrieves, drafts and checks, then one `answer` event with
 * the saved, support-checked exchange, or one `error` event. Nothing but stage names arrives
 * before the answer, and this client only ever resolves with an `answer` event that passes the
 * shared schema: a stream that ends without one is an error, never a partial answer.
 */

export interface SseEvent {
  event: string;
  data: string;
}

/** Incremental parser for `text/event-stream` (comments ignored, multi-line data joined). */
export class SseParser {
  private buffer = '';

  push(chunk: string): SseEvent[] {
    this.buffer += chunk.replace(/\r\n?/g, '\n');
    const events: SseEvent[] = [];
    let end: number;
    while ((end = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line === '' || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length > 0) events.push({ event, data: data.join('\n') });
    }
    return events;
  }
}

export const STREAM_INTERRUPTED_MESSAGE =
  'The connection was interrupted before the answer was ready. Your question may not have been saved; refresh the conversation or ask again.';
const BAD_STREAM_MESSAGE = 'The server sent an unexpected response. Please try again.';

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface AskOptions {
  conversationId: string | null;
  question: string;
  onProgress?: (stage: AskStage) => void;
  signal?: AbortSignal;
}

export async function askQuestion({
  conversationId,
  question,
  onProgress,
  signal,
}: AskOptions): Promise<AskResponse> {
  const path = conversationId
    ? `/api/conversations/${encodeURIComponent(conversationId)}/messages`
    : '/api/conversations';
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ question }),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiRequestError(0, 'network_error', NETWORK_ERROR_MESSAGE);
  }
  if (!res.ok) throw await errorFromResponse(res);

  const type = res.headers.get('content-type') ?? '';
  if (!type.startsWith('text/event-stream')) {
    // A JSON answer (an API without streaming) is accepted only if it is a whole saved answer.
    const parsed = askResponseSchema.safeParse(parseJson(await res.text()));
    if (!parsed.success) throw new ApiRequestError(res.status, 'bad_response', BAD_STREAM_MESSAGE);
    return parsed.data;
  }
  if (!res.body) throw new ApiRequestError(res.status, 'bad_response', BAD_STREAM_MESSAGE);

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  const parser = new SseParser();
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<string>;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new ApiRequestError(0, 'network_error', STREAM_INTERRUPTED_MESSAGE);
      }
      if (chunk.done) break;
      for (const ev of parser.push(chunk.value)) {
        const data = parseJson(ev.data);
        if (ev.event === 'progress') {
          // Only a known stage name is used; anything else in the event is ignored.
          const p = askProgressEventSchema.safeParse(data);
          if (p.success) onProgress?.(p.data.stage);
        } else if (ev.event === 'answer') {
          const a = askResponseSchema.safeParse(data);
          if (!a.success) throw new ApiRequestError(200, 'bad_response', BAD_STREAM_MESSAGE);
          return a.data;
        } else if (ev.event === 'error') {
          const e = apiErrorSchema.safeParse(data);
          if (!e.success) throw new ApiRequestError(200, 'bad_response', BAD_STREAM_MESSAGE);
          throw new ApiRequestError(200, e.data.error.code, e.data.error.message);
        }
      }
    }
  } finally {
    // Closes the connection if we stopped reading early (answer, error, bad event).
    void reader.cancel().catch(() => undefined);
  }
  throw new ApiRequestError(0, 'network_error', STREAM_INTERRUPTED_MESSAGE);
}
