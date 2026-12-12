import type { ApiError, ApiErrorCode } from '@app/shared';
import type { Response } from 'express';

/** An error that maps directly to an HTTP response. Messages must be fixed strings. */
export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly fields?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

export function sendError(
  res: Response,
  status: number,
  code: ApiErrorCode,
  message: string,
  fields?: { path: string; message: string }[],
): void {
  const body: ApiError = { error: fields ? { code, message, fields } : { code, message } };
  res.status(status).json(body);
}

export const unauthenticated = (): HttpError =>
  new HttpError(401, 'unauthenticated', 'Authentication required.');
