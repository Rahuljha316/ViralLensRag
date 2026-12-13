import { apiErrorSchema, type ApiErrorCode } from '@app/shared';
import type { z } from 'zod';

/**
 * Calls the API through the same-origin `/api` rewrite. Responses are validated with the shared
 * zod schemas, so the UI never renders a shape it did not expect. Error messages come from the
 * API, which only ever sends fixed strings (never echoed input or provider text).
 */
export class ApiRequestError extends Error {
  override readonly name = 'ApiRequestError';
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode | 'network_error' | 'bad_response',
    message: string,
  ) {
    super(message);
  }
}

export const NETWORK_ERROR_MESSAGE =
  'Could not reach the server. Check your connection and try again.';
const BAD_RESPONSE_MESSAGE = 'The server sent an unexpected response. Please try again.';

/** Turns a non-2xx response into an ApiRequestError with the API's fixed message. */
export async function errorFromResponse(res: Response): Promise<ApiRequestError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON (a proxy error page, for example).
  }
  const parsed = apiErrorSchema.safeParse(body);
  if (parsed.success) {
    return new ApiRequestError(res.status, parsed.data.error.code, parsed.data.error.message);
  }
  return new ApiRequestError(
    res.status,
    res.status === 401 ? 'unauthenticated' : 'bad_response',
    res.status === 401 ? 'Authentication required.' : BAD_RESPONSE_MESSAGE,
  );
}

export async function apiFetch<S extends z.ZodType>(
  path: string,
  schema: S,
  init: RequestInit = {},
): Promise<z.infer<S>> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...init });
  } catch (err) {
    if (init.signal?.aborted) throw err;
    throw new ApiRequestError(0, 'network_error', NETWORK_ERROR_MESSAGE);
  }
  if (!res.ok) throw await errorFromResponse(res);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ApiRequestError(res.status, 'bad_response', BAD_RESPONSE_MESSAGE);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiRequestError(res.status, 'bad_response', BAD_RESPONSE_MESSAGE);
  return parsed.data;
}

/** POST with a JSON body (the API's Origin check is satisfied by the browser's Origin header). */
export function postJson<S extends z.ZodType>(
  path: string,
  schema: S,
  body: unknown,
  init: RequestInit = {},
): Promise<z.infer<S>> {
  return apiFetch(path, schema, {
    ...init,
    method: 'POST',
    headers: withJsonContentType(init.headers),
    body: JSON.stringify(body),
  });
}

export function errorMessage(err: unknown): string {
  return err instanceof ApiRequestError ? err.message : BAD_RESPONSE_MESSAGE;
}

function withJsonContentType(headers: HeadersInit | undefined): Headers {
  const h = new Headers(headers);
  h.set('Content-Type', 'application/json');
  return h;
}
