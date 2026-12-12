import type { IngestErrorCode } from '@app/shared';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { withUser } from '../../db/withUser.js';
import { EmbeddingError, type EmbeddingProvider } from '../../providers/embedding/types.js';
import { ObjectTooLargeError, type StorageAdapter } from '../../storage/StorageAdapter.js';
import type { JobSender } from '../jobs/boss.js';
import { ingestPayloadSchema } from '../jobs/queues.js';
import { processDocument } from './document.js';
import { IngestError, isIngestError } from './errors.js';
import { extractPdf, type ExtractOptions, type RawDocument } from './pdf/extract.js';
import { activateVersion, claimVersion, failVersion } from './repository.js';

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
}

export type IngestOutcome =
  | 'dropped' // malformed payload
  | 'skipped' // nothing to do: gone, cancelled, already ready or failed
  | 'ready'
  | 'failed'
  | 'not_activated'; // finished, but cancelled or deleted meanwhile

const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');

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
      { signal },
    );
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
      },
      'ingest: version activated',
    );
    return 'ready';
  } catch (err) {
    const code = terminalCode(err);
    if (!code) {
      log.warn({ err: describe(err) }, 'ingest: transient failure, will retry');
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
  }
}

function terminalCode(err: unknown): IngestErrorCode | null {
  if (isIngestError(err)) return err.code;
  if (err instanceof EmbeddingError && !err.transient) return 'embedding_rejected';
  return null;
}

/** Error summary for logs: name, code and message only (never `detail` or causes). */
function describe(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { message: String(err) };
  return { name: err.name, code: errnoCode(err), message: err.message };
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
