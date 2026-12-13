import type { WorkHandler } from 'pg-boss';
import { safeError, type SafeErrorInfo } from '../../logging/safeError.js';

/**
 * What a failed job leaves in pg-boss's job table.
 *
 * When a handler throws, pg-boss passes the error to `fail()`, which stores it with
 * serialize-error in `pgboss.job.output`: name, message, stack (whose first line repeats the
 * message), `code`, the whole `cause` chain and every own enumerable property. A dead-lettered
 * job's output is copied again into its dead-letter job's `source_output`. An unexpected error can
 * quote user data in any of those: PostgreSQL messages quote values, a check violation's `detail`
 * holds the failing row (chunk text included), and causes carry the same.
 *
 * So every handler is wrapped (`persistSafely`) and rethrows a `JobFailure` instead: its message
 * and stack header are built from the `safeError` summary, its only own properties are that
 * summary and the error code, and it has no cause. Retrying is unaffected: pg-boss retries or
 * dead-letters on any throw and never inspects the error, and the application's own transient /
 * terminal decision is made inside the handler before anything is thrown. The original error is
 * still what the handler logged (as a safe summary) before rethrowing.
 */
export class JobFailure extends Error {
  override readonly name = 'JobFailure';
  /** SQLSTATE / errno / ingest code, kept at the top level where pg-boss reads `code`. */
  readonly code: string | undefined;
  /** The safe summary of the original error (stack kept once, on `stack`). */
  readonly error: Omit<SafeErrorInfo, 'stack'>;

  constructor(original: unknown) {
    const info = safeError(original);
    const headline = info.message ?? `${info.type} (${info.category})`;
    super(headline);
    const { stack, ...rest } = info;
    this.error = rest;
    this.code = info.code;
    // Header from the safe headline, frames from the original throw site.
    this.stack = stack
      ? `${this.name}: ${headline}\n${stack
          .split('\n')
          .map((l) => `    ${l}`)
          .join('\n')}`
      : `${this.name}: ${headline}`;
  }
}

export function toJobFailure(err: unknown): JobFailure {
  return err instanceof JobFailure ? err : new JobFailure(err);
}

/** Wraps a pg-boss handler so that whatever it throws is stored as a `JobFailure`. */
export function persistSafely<ReqData>(handler: WorkHandler<ReqData>): WorkHandler<ReqData> {
  return async (jobs) => {
    try {
      return (await handler(jobs)) as unknown;
    } catch (err) {
      throw toJobFailure(err);
    }
  };
}
