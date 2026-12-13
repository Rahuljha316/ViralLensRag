import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { safeError } from '../logging/safeError.js';
import { HttpError, sendError } from './errors.js';

export const notFoundHandler: RequestHandler = (_req, res) => {
  sendError(res, 404, 'not_found', 'Not found.');
};

/** The request-scoped logger (carries the request id) when pino-http attached one. */
function requestLogger(req: Request, fallback: Logger): Logger {
  return (req as { log?: Logger }).log ?? fallback;
}

/**
 * Last-resort error handler. Clients get fixed messages only. Unexpected errors are logged as a
 * `safeError` summary (class, category, codes, stack frames): never the raw message, which can
 * quote SQL values, provider response bodies or request content.
 *
 * Errors are never passed on to Express's default handler, which prints `err.stack` (message
 * included) to stderr outside the logger.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  // Express recognises an error handler by its four parameters; `next` is deliberately unused.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (err: unknown, req, res, _next) => {
    if (res.headersSent) {
      // Too late for an error response: log, then drop the connection as Express would.
      requestLogger(req, logger).error(
        { err: safeError(err) },
        'error after response started; connection closed',
      );
      req.socket.destroy();
      return;
    }
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message, err.fields);
      return;
    }
    // body-parser errors carry `type` and `status`.
    const type = (err as { type?: string } | null)?.type;
    if (type === 'entity.parse.failed') {
      sendError(res, 400, 'bad_request', 'Malformed JSON body.');
      return;
    }
    if (type === 'entity.too.large') {
      sendError(res, 413, 'payload_too_large', 'Request body too large.');
      return;
    }
    const status = (err as { status?: number } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // Library errors carrying a 4xx (e.g. a malformed URL parameter). Logged as a safe summary
      // so that an unexpected source (say, a provider error that escaped its adapter) is visible.
      requestLogger(req, logger).warn({ err: safeError(err) }, 'request rejected with 4xx');
      sendError(res, 400, 'bad_request', 'Bad request.');
      return;
    }
    requestLogger(req, logger).error({ err: safeError(err) }, 'unhandled error');
    sendError(res, 500, 'internal_error', 'Something went wrong.');
  };
}
