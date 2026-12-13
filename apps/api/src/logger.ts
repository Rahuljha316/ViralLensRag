import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';
import { safeError } from './logging/safeError.js';

/**
 * Application logger. Request logs carry method, path, status and timing only: no headers (so no
 * cookies), no bodies (so no passwords, questions, answers or document text).
 *
 * Errors logged under `err`/`error` go through `safeError`: class, category, codes, HTTP status,
 * provider metadata and stack frames, never the raw message, `cause` text, response bodies or
 * pg `detail`. The redaction list is a second line of defence for field names that would only
 * ever hold content or secrets; no call site should log them in the first place.
 */
export const REDACTED_PATHS = [
  'req.headers',
  'res.headers',
  'headers',
  'authorization',
  'cookie',
  'password',
  'apiKey',
  'api_key',
  'question',
  'answer',
  'prompt',
  'system',
  'messages',
  'passages',
  'content',
  'body',
  'text',
  'query',
  'standaloneQuery',
  'history',
].flatMap((k) => (k.includes('.') ? [k] : [k, `*.${k}`]));

export function createLogger(
  level: LevelWithSilent = 'info',
  destination?: DestinationStream,
): Logger {
  return pino(
    {
      level,
      serializers: { err: safeError, error: safeError },
      redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
    },
    destination,
  );
}
