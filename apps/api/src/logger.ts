import { pino, type Logger, type LevelWithSilent } from 'pino';

/**
 * Application logger. Request logs carry method, path, status and timing only: no headers (so no
 * cookies), no bodies (so no passwords, questions, answers or document text). PostgreSQL error
 * `detail` can quote row values (for example an email in a unique violation) and is redacted.
 */
export function createLogger(level: LevelWithSilent = 'info'): Logger {
  return pino({
    level,
    redact: {
      paths: [
        'req.headers',
        'res.headers',
        'err.detail',
        'err.where',
        'err.parameters',
        'password',
        '*.password',
      ],
      censor: '[redacted]',
    },
  });
}
