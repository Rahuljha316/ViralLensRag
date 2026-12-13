import type { IngestErrorCode } from '@app/shared';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { withUser } from '../../db/withUser.js';
import { safeError } from '../../logging/safeError.js';
import { EmbeddingError, type EmbeddingProvider } from '../../providers/embedding/types.js';
import { ObjectTooLargeError, type StorageAdapter } from '../../storage/StorageAdapter.js';
import type { JobSender } from '../jobs/boss.js';
import { ingestPayloadSchema } from '../jobs/queues.js';
import { processDocument } from './document.js';
import { IngestError, isIngestError } from './errors.js';
import { extractPdf, type ExtractOptions, type RawDocument } from './pdf/extract.js';
import {
  activateVersion,
  claimVersion,
  failVersion,
  scheduleIngestResume,
  touchVersion,
  type ClaimedVersion,
} from './repository.js';

export interface IngestLimits {
  maxPages: number;
  maxFileBytes: number;
  extractTimeoutMs: number;
  extractMaxHeapMb: number;
}

export interface IngestDeps {
  pool: Pool;
  storage: StorageAdapter;
  jobs: JobSender;
  embedder: EmbeddingProvider;
  logger: Logger;
  limits: IngestLimits;
  /** Injectable for tests; defaults to the worker-thread extractor. */
  extract?: (data: Uint8Array, opts: ExtractOptions) => Promise<RawDocument>;
  /**
   * A version uploaded longer ago than this is failed rather than paused again for the rate
   * limit (the worker passes RECONCILE_GIVE_UP_HOURS). Default 24 hours.
   */
  giveUpAfterMs?: number;
  /** Interval of the progress heartbeat while a version is processed. Default one minute. */
  heartbeatMs?: number;
}

export type IngestOutcome =
  | 'dropped' // malformed payload
  | 'skipped' // nothing to do: gone, cancelled, already ready or failed
  | 'ready'
  | 'failed'
  | 'not_activated' // finished, but cancelled or deleted meanwhile
  | 'paused'; // rate limited: a successor job is scheduled to start later

const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');

const DEFAULT_GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 60_000;
/**
 * A rate-limit pause resumes after the provider's Retry-After, within these bounds. The upper
 * bound stays well below reconciliation's stale threshold (at least 20 minutes), so a paused
 * version is never taken for a lost one.
 */
const RESUME_DEFAULT_SECONDS = 60;
const RESUME_MIN_SECONDS = 30;
const RESUME_MAX_SECONDS = 600;

export function resumeDelaySeconds(retryAfterMs: number | undefined): number {
  const seconds =
    retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : RESUME_DEFAULT_SECONDS;
  return Math.min(RESUME_MAX_SECONDS, Math.max(RESUME_MIN_SECONDS, seconds));
}

/** The embedder gave up waiting for the provider's rate limit (it is not a real failure). */
function isRateLimitPause(err: unknown): err is EmbeddingError {
  return err instanceof EmbeddingError && err.transient && err.category === 'rate_limited';
}

/**
 * Refreshes the version's `updated_at` while it is processed: on every `beat()` (after each
 * embedding batch) and on a timer (covering rate-limit waits, extraction and slow requests).
 * Reconciliation re-sends only versions untouched for RECONCILE_STALE_MINUTES, so a working job is
 * never taken for a lost one, while a crashed worker's version goes stale and is recovered.
 * Touches never overlap; a failed touch is logged, not fatal.
 */
function startProgressHeartbeat(
  touch: () => Promise<unknown>,
  intervalMs: number,
  log: Logger,
): { beat: () => void; stop: () => Promise<void> } {
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  const beat = (): void => {
    if (stopped || inFlight) return;
    inFlight = touch()
      .then(
        () => undefined,
        (err: unknown) => {
          log.warn({ err: safeError(err) }, 'ingest: progress heartbeat failed');
        },
      )
      .finally(() => {
        inFlight = null;
      });
  };
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  return {
    beat,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Reads the stored original. Missing or unreadable originals are terminal ingestion failures
 * (`file_missing` / `file_unreadable`), never a version stuck in processing. A file whose size
 * differs from the upload, or that does not start like a PDF, was damaged after upload.
 * Other I/O errors (EMFILE, EIO, ...) may be transient and are rethrown for a retry.
 */
async function readOriginal(
  storage: StorageAdapter,
  key: string | null,
  expectedSize: number,
  maxBytes: number,
): Promise<Buffer> {
  if (!key) throw new IngestError('file_missing');
  let bytes: Buffer;
  try {
    bytes = await storage.read(key, maxBytes);
  } catch (err) {
    if (err instanceof ObjectTooLargeError) throw new IngestError('file_unreadable');
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new IngestError('file_missing');
    if (code === 'EISDIR' || code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      throw new IngestError('file_unreadable');
    }
    throw err;
  }
  if (bytes.length !== expectedSize || !bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw new IngestError('file_unreadable');
  }
  return bytes;
}

/**
 * The `ingest` job (PLAN.md §10). Three short transactions around the long work:
 *
 *   claim (withUser) → read file → extract (worker thread) → classify/chunk → embed
 *     → activate (withUser)        on success
 *     → failVersion (withUser)     on a terminal failure: failed + delete-file, job completes
 *     → throw                      on a transient failure: pg-boss retries; after the last
 *                                  retry the job is dead-lettered to `ingest-dead`
 *     → scheduleIngestResume       when the provider's rate limit does not clear in time: the
 *                                  next job is queued with a delayed start, this one completes
 *
 * While the job works, a heartbeat refreshes the version's `updated_at` (after each embedding
 * batch and every minute), so reconciliation leaves a slow or rate-limited job alone.
 *
 * Nothing is written for the version until activation, and activation inserts the chunks,
 * marks the version ready and switches `current_version_id` in one transaction, so a version
 * is never searchable before all its chunks and embeddings are stored, and a failed or retried
 * attempt leaves nothing behind. Job payloads and logs carry ids only, never document content.
 */
export async function handleIngest(
  deps: IngestDeps,
  job: { data: unknown; signal?: AbortSignal | undefined },
): Promise<IngestOutcome> {
  const parsed = ingestPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.logger.error('ingest: malformed payload dropped');
    return 'dropped';
  }
  const { userId, versionId } = parsed.data;
  const log = deps.logger.child({ versionId });
  const signal = job.signal;

  const claim = await withUser(deps.pool, userId, (tx) => claimVersion(tx, versionId));
  if (!claim) {
    log.info('ingest: nothing to do');
    return 'skipped';
  }

  const heartbeat = startProgressHeartbeat(
    () => withUser(deps.pool, userId, (tx) => touchVersion(tx, versionId)),
    deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    log,
  );
  let pageCount: number | null = null;
  try {
    const bytes = await readOriginal(
      deps.storage,
      claim.storageKey,
      claim.sizeBytes,
      deps.limits.maxFileBytes,
    );
    const raw = await (deps.extract ?? extractPdf)(bytes, {
      maxPages: deps.limits.maxPages,
      timeoutMs: deps.limits.extractTimeoutMs,
      maxHeapMb: deps.limits.extractMaxHeapMb,
      signal,
    });
    pageCount = raw.numPages;
    const doc = processDocument(raw, claim.title);
    const vectors = await deps.embedder.embedDocuments(
      doc.chunks.map((c) => c.embedText),
      { signal, onBatch: heartbeat.beat },
    );
    // No touch may wait on the version's row lock while activation holds it.
    await heartbeat.stop();
    // The job lost its claim (expired, or the worker is stopping): leave activation to the retry.
    signal?.throwIfAborted();

    const result = await withUser(deps.pool, userId, (tx) =>
      activateVersion(tx, deps.jobs, {
        versionId,
        documentId: claim.documentId,
        pageCount: doc.pageCount,
        skippedPages: doc.skippedPages,
        chunks: doc.chunks,
        vectors,
        embeddingModel: deps.embedder.model,
      }),
    );
    if (!result.activated) {
      log.info({ reason: result.reason }, 'ingest: finished but not activated');
      return 'not_activated';
    }
    log.info(
      {
        chunks: result.chunkCount,
        pages: doc.pageCount,
        skippedPages: doc.skippedPages.length,
        superseded: result.supersededVersionId,
        redacted: result.redacted,
        redactedQuestions: result.redactedQuestions,
      },
      'ingest: version activated',
    );
    return 'ready';
  } catch (err) {
    await heartbeat.stop();
    if (isRateLimitPause(err) && !signal?.aborted) {
      return await pauseForRateLimit(deps, claim, userId, err, log);
    }
    const code = terminalCode(err);
    if (!code) {
      log.warn({ err: safeError(err) }, 'ingest: transient failure, will retry');
      throw err;
    }
    const failed = await withUser(deps.pool, userId, (tx) =>
      failVersion(
        tx,
        deps.jobs,
        versionId,
        code,
        isIngestError(err) ? (err.pageCount ?? pageCount) : pageCount,
      ),
    );
    log.info({ code, failed }, 'ingest: terminal failure');
    return failed ? 'failed' : 'not_activated';
  } finally {
    await heartbeat.stop();
  }
}

/**
 * The provider's rate limit did not clear within the embedder's wait budget. That is not a
 * failure of this document, so it does not use up a pg-boss retry: the next job for the version
 * is scheduled to start after Retry-After (scheduleIngestResume) and this job completes. Nothing
 * of the attempt is kept; the next job embeds the document from the start (activation still
 * writes exactly one copy).
 *
 * A version still being retried past the give-up limit is failed instead, so a key that is
 * permanently over its limit cannot keep a version processing forever. If scheduling fails, the
 * error is thrown: this job fails and pg-boss retries it, so the version is never left without a
 * job.
 */
async function pauseForRateLimit(
  deps: IngestDeps,
  claim: ClaimedVersion,
  userId: string,
  err: EmbeddingError,
  log: Logger,
): Promise<IngestOutcome> {
  const { versionId } = claim;
  if (claim.ageMs > (deps.giveUpAfterMs ?? DEFAULT_GIVE_UP_AFTER_MS)) {
    const failed = await withUser(deps.pool, userId, (tx) =>
      failVersion(tx, deps.jobs, versionId, 'processing_failed'),
    );
    log.warn({ failed }, 'ingest: still rate limited after the give-up limit');
    return failed ? 'failed' : 'not_activated';
  }
  const delaySeconds = resumeDelaySeconds(err.retryAfterMs);
  let result;
  try {
    result = await withUser(deps.pool, userId, (tx) =>
      scheduleIngestResume(tx, deps.jobs, versionId, delaySeconds),
    );
  } catch (scheduleErr) {
    log.warn(
      { err: safeError(scheduleErr) },
      'ingest: could not schedule the resume after a rate-limit pause; the job will retry',
    );
    throw scheduleErr;
  }
  if (result === 'not_processing') {
    log.info('ingest: rate limited, and the version is no longer processing');
    return 'not_activated';
  }
  log.info({ delaySeconds, resume: result }, 'ingest: paused for the embedding rate limit');
  return 'paused';
}

function terminalCode(err: unknown): IngestErrorCode | null {
  if (isIngestError(err)) return err.code;
  if (err instanceof EmbeddingError && !err.transient) return 'embedding_rejected';
  return null;
}

/**
 * `ingest-dead`: the job failed on every retry (or expired every time). The version becomes
 * `failed: processing_failed` and its file is queued for deletion, in one transaction.
 */
export async function handleIngestDead(
  deps: Pick<IngestDeps, 'pool' | 'jobs' | 'logger'>,
  data: unknown,
): Promise<void> {
  const parsed = ingestPayloadSchema.safeParse(data);
  if (!parsed.success) {
    deps.logger.error('ingest-dead: malformed payload dropped');
    return;
  }
  const { userId, versionId } = parsed.data;
  const failed = await withUser(deps.pool, userId, (tx) =>
    failVersion(tx, deps.jobs, versionId, 'processing_failed'),
  );
  deps.logger.warn({ versionId, failed }, 'ingest exhausted its retries');
}
