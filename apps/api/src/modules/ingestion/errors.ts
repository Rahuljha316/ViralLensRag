import type { IngestErrorCode } from '@app/shared';

/**
 * A terminal ingestion failure (PLAN.md §10): retrying cannot help, so the version is marked
 * `failed` with this code and its file is queued for deletion, in one transaction. Anything else
 * thrown by the pipeline is treated as transient and retried by pg-boss; once retries are
 * exhausted the job is dead-lettered and `ingest-dead` fails the version.
 */
export class IngestError extends Error {
  override readonly name = 'IngestError';
  constructor(
    readonly code: IngestErrorCode,
    /** Known by the time of failure, e.g. for `too_many_pages`. */
    readonly pageCount: number | null = null,
  ) {
    super(code);
  }
}

export function isIngestError(err: unknown): err is IngestError {
  return err instanceof IngestError;
}
