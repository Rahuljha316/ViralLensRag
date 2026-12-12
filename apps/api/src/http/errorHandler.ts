import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { HttpError, sendError } from './errors.js';

export const notFoundHandler: RequestHandler = (_req, res) => {
  sendError(res, 404, 'not_found', 'Not found.');
};

/**
 * Last-resort error handler. Clients get fixed messages only; unexpected errors are logged with
 * their stack but never echoed (they could contain SQL or internal detail).
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message, err.fields);
      return;
    }
    // body-parser errors carry `type` and `status`.
    const type = (err as { type?: string }).type;
    if (type === 'entity.parse.failed') {
      sendError(res, 400, 'bad_request', 'Malformed JSON body.');
      return;
    }
    if (type === 'entity.too.large') {
      sendError(res, 413, 'payload_too_large', 'Request body too large.');
      return;
    }
    const status = (err as { status?: number }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      sendError(res, 400, 'bad_request', 'Bad request.');
      return;
    }
    logger.error({ err }, 'unhandled error');
    sendError(res, 500, 'internal_error', 'Something went wrong.');
  };
}
